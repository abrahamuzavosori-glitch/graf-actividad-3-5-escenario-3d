import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { PointerLockControls } from 'three/addons/controls/PointerLockControls.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';

// ==========================================
// 1. SINTETIZADOR DE AUDIO PROCEDURAL (WEB AUDIO)
// ==========================================
// Archivos de sonido (carpeta ./source/sounds/)
const SOUND_DIR = './source/sounds/';
const SOUND_FILES = {
  ambient: 'ambientesonido.mp3',
  jaegerStep: 'caminarjaeger.mp3',
  cannon: 'cañonsonido.mp3',
  punch: 'golpear.mp3',
  kaijuHit: 'golpesdelkaijualjaeger.mp3',
  kaijuStep: 'kaijucaminar.mp3',
  kaijuVoice: 'sonidokaiju.mp3'
};

// Fragmentos (en segundos) que se usan de cada archivo. Se midieron en los audios:
//  - cañón: el archivo trae ~5.5 s de zumbido de carga y el "bom" empieza en 5.47 s (pico en 5.65 s)
//  - golpear: es un crescendo que arranca en 0.24 s y llega a ~85% de fuerza en 0.47 s; se empieza en 0.24 s
//    para que el impacto llegue 0.23 s después, justo cuando el puño termina de extenderse
//  - pasos del Jaeger: 3 pasos en 0.05 s, 1.05 s y 2.05 s; cada uno se usa por separado
//  - pasos del Kaiju: 2 pisadas (0 s y 0.88 s)
//  - golpes del Kaiju: 3 golpes dobles en 0.8 s, 2.6 s y 4.0 s
const SOUND_SLICES = {
  jaegerStep: [{ start: 0.03, dur: 0.8 }, { start: 1.03, dur: 0.8 }, { start: 2.03, dur: 0.74 }],
  kaijuStep:  [{ start: 0.0, dur: 0.9 }, { start: 0.88, dur: 1.2 }],
  kaijuHit:   [{ start: 0.70, dur: 1.3 }, { start: 2.40, dur: 1.3 }, { start: 3.92, dur: 1.3 }],
  punch:      [{ start: 0.24, dur: 1.4 }],
  cannon:     [{ start: 5.47, dur: 2.0 }]
};

const AMBIENT_VOLUME = 0.2;        // música de ambiente tenue
const AMBIENT_CROSSFADE = 2.5;     // segundos de mezcla entre una vuelta y la siguiente (sin cortes)

class SoundEngine {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.buffers = {};
    this.last = {};
    this.master = null;
    this.sfxBus = null;
    this.ambientIn = null;
    this.ambient = { running: false, nextAt: 0 };
    this._p = new THREE.Vector3();
    this._f = new THREE.Vector3();
    this._u = new THREE.Vector3();
  }

  ensureContext() {
    if (this.ctx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    this.ctx = ctx;

    // salida con compresor para que varios sonidos juntos no saturen
    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : 1;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.knee.value = 20;
    comp.ratio.value = 4;
    comp.attack.value = 0.005;
    comp.release.value = 0.2;
    this.master.connect(comp);
    comp.connect(ctx.destination);

    this.sfxBus = ctx.createGain();
    this.sfxBus.connect(this.master);

    // Ambiente envolvente: paneo lento de izquierda a derecha + reverberación
    this.ambientIn = ctx.createGain();
    const pan = ctx.createStereoPanner();
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.07;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 0.35;
    lfo.connect(lfoGain);
    lfoGain.connect(pan.pan);
    lfo.start();

    const ambOut = ctx.createGain();
    ambOut.gain.value = AMBIENT_VOLUME;
    this.ambientIn.connect(pan);
    pan.connect(ambOut);
    ambOut.connect(this.master);

    const conv = ctx.createConvolver();
    conv.buffer = this._impulse(2.6);
    const wet = ctx.createGain();
    wet.gain.value = 0.5;
    pan.connect(conv);
    conv.connect(wet);
    wet.connect(ambOut);
  }

  _impulse(seconds) {
    const ctx = this.ctx;
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.6);
    }
    return buf;
  }

  init() {
    this.ensureContext();
    if (this.ctx.state === 'suspended') this.ctx.resume();
  }

  toggleMute() {
    this.muted = !this.muted;
    if (this.master) this.master.gain.setTargetAtTime(this.muted ? 0 : 1, this.ctx.currentTime, 0.03);
  }

  async loadAll() {
    this.ensureContext();
    await Promise.all(Object.entries(SOUND_FILES).map(async ([key, file]) => {
      try {
        const res = await fetch(encodeURI(SOUND_DIR + file));
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.arrayBuffer();
        this.buffers[key] = await this.ctx.decodeAudioData(data);
      } catch (err) {
        console.warn('No se pudo cargar el sonido', SOUND_DIR + file, err);
      }
    }));
    console.info('Sonidos cargados:', Object.keys(this.buffers).join(', ') || 'ninguno');
  }

  // ---------- música de ambiente (bucle con mezcla suave entre vueltas) ----------
  startAmbient() {
    if (!this.ctx || !this.buffers.ambient || this.ambient.running) return;
    this.ambient.running = true;
    this._spawnAmbient(this.ctx.currentTime + 0.05);
  }

  _spawnAmbient(when) {
    const ctx = this.ctx;
    const buf = this.buffers.ambient;
    const XF = AMBIENT_CROSSFADE;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const g = ctx.createGain();
    const end = when + buf.duration;
    g.gain.setValueAtTime(0.0001, when);
    g.gain.linearRampToValueAtTime(1, when + XF);
    g.gain.setValueAtTime(1, end - XF);
    g.gain.linearRampToValueAtTime(0.0001, end);
    src.connect(g);
    g.connect(this.ambientIn);
    src.start(when);
    src.stop(end + 0.05);
    this.ambient.nextAt = end - XF;
  }

  // Se llama en cada cuadro: mantiene el ambiente y coloca al "oyente" donde está la cámara
  update(camera) {
    if (!this.ctx) return;
    const ctx = this.ctx;
    if (this.ambient.running && ctx.currentTime + 0.6 >= this.ambient.nextAt) {
      this._spawnAmbient(Math.max(this.ambient.nextAt, ctx.currentTime));
    }
    camera.updateMatrixWorld();
    const p = this._p.setFromMatrixPosition(camera.matrixWorld);
    const f = this._f.set(0, 0, -1).transformDirection(camera.matrixWorld);
    const u = this._u.set(0, 1, 0).transformDirection(camera.matrixWorld);
    const l = ctx.listener;
    if (l.positionX) {
      const t = ctx.currentTime;
      l.positionX.setValueAtTime(p.x, t);
      l.positionY.setValueAtTime(p.y, t);
      l.positionZ.setValueAtTime(p.z, t);
      l.forwardX.setValueAtTime(f.x, t);
      l.forwardY.setValueAtTime(f.y, t);
      l.forwardZ.setValueAtTime(f.z, t);
      l.upX.setValueAtTime(u.x, t);
      l.upY.setValueAtTime(u.y, t);
      l.upZ.setValueAtTime(u.z, t);
    } else {
      l.setPosition(p.x, p.y, p.z);
      l.setOrientation(f.x, f.y, f.z, u.x, u.y, u.z);
    }
  }

  // ---------- reproducción de fragmentos ----------
  _pick(name) {
    const n = SOUND_SLICES[name] ? SOUND_SLICES[name].length : 1;
    if (!this.buffers[name]) return -1;
    let idx = Math.floor(Math.random() * n);
    if (n > 1 && idx === this.last[name]) idx = (idx + 1) % n;
    this.last[name] = idx;
    return idx;
  }

  _play(name, idx, o = {}) {
    if (!this.ctx || this.muted || idx < 0) return null;
    const buf = this.buffers[name];
    if (!buf) return null;
    const ctx = this.ctx;
    const sl = (SOUND_SLICES[name] && SOUND_SLICES[name][idx]) || { start: 0, dur: buf.duration };
    const rate = o.rate || 1;
    const vol = o.gain !== undefined ? o.gain : 1;
    const dur = Math.min(sl.dur, buf.duration - sl.start);
    const real = dur / rate;
    const t0 = ctx.currentTime;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;

    const g = ctx.createGain();
    const fade = Math.min(0.2, real * 0.4);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(vol, t0 + 0.004);
    g.gain.setValueAtTime(vol, t0 + real - fade);
    g.gain.linearRampToValueAtTime(0.0001, t0 + real);
    src.connect(g);

    let out = g;
    if (o.pos) {
      // sonido posicional: se oye más fuerte y hacia su lado según dónde esté
      const pn = ctx.createPanner();
      pn.panningModel = 'equalpower';
      pn.distanceModel = 'inverse';
      pn.refDistance = 30;
      pn.rolloffFactor = 1.1;
      pn.maxDistance = 500;
      if (pn.positionX) {
        pn.positionX.value = o.pos.x;
        pn.positionY.value = o.pos.y;
        pn.positionZ.value = o.pos.z;
      } else {
        pn.setPosition(o.pos.x, o.pos.y, o.pos.z);
      }
      g.connect(pn);
      out = pn;
    }
    out.connect(this.sfxBus);
    src.start(t0, sl.start, dur);
    return src;
  }

  // ---------- eventos del juego ----------
  playCannon() {
    if (!this._play('cannon', 0, { gain: 0.9 })) this._synthPlasma();
  }

  playPunch() {
    if (!this._play('punch', 0, { gain: 0.95 })) this._synthPunch();
  }

  playJaegerStep(running = false, mul = 1) {
    const ok = this._play('jaegerStep', this._pick('jaegerStep'), {
      gain: (running ? 0.7 : 0.55) * mul,
      rate: 0.95 + Math.random() * 0.1
    });
    if (!ok) this._synthStep();
  }

  playKaijuStep(pos, mul = 1) {
    const ok = this._play('kaijuStep', this._pick('kaijuStep'), {
      gain: 1.2 * mul,
      rate: 0.96 + Math.random() * 0.08,
      pos
    });
    if (!ok) this._synthStep();
  }

  playKaijuVoice(pos) {
    const ok = this._play('kaijuVoice', 0, { gain: 1.1, rate: 0.95 + Math.random() * 0.1, pos });
    if (!ok) this._synthRoar();
  }

  playKaijuHit(mul = 1) {
    const ok = this._play('kaijuHit', this._pick('kaijuHit'), { gain: mul });
    if (!ok) this._synthPunch();
  }

  playBlock() {
    this.playTone(320, 140, 0.2, 'square', 0.2);
  }

  playExplosion() {
    this.playTone(110, 28, 0.55, 'sawtooth', 0.28);
  }

  playVent() {
    this.playTone(550, 180, 0.4, 'sine', 0.1);
  }

  // ---------- respaldo sintetizado (si falta algún archivo) ----------
  playTone(freq, endFreq, duration, type = 'sawtooth', gainVal = 0.15) {
    if (this.muted) return;
    this.init();
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, this.ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(Math.max(endFreq, 20), this.ctx.currentTime + duration);
    gain.gain.setValueAtTime(gainVal, this.ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + duration);
    osc.connect(gain);
    gain.connect(this.sfxBus || this.ctx.destination);
    osc.start();
    osc.stop(this.ctx.currentTime + duration);
  }

  _synthPlasma() {
    this.playTone(760, 110, 0.35, 'sawtooth', 0.18);
    this.playTone(1250, 240, 0.25, 'sine', 0.12);
  }

  _synthPunch() {
    this.playTone(165, 32, 0.34, 'triangle', 0.32);
    this.playTone(430, 80, 0.18, 'square', 0.15);
  }

  _synthStep() {
    this.playTone(74, 26, 0.2, 'triangle', 0.18);
  }

  _synthRoar() {
    this.playTone(135, 42, 0.65, 'sawtooth', 0.22);
    this.playTone(95, 28, 0.7, 'triangle', 0.2);
  }
}

const sfx = new SoundEngine();

// ==========================================
// 2. ESCENA, CÁMARA, LUCES Y OCÉANO
// ==========================================
const canvas = document.getElementById('game-canvas');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.55;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x061021); // respaldo mientras carga el HDRI
// Niebla gris clara: lo que se aleja de la cámara se va perdiendo en la neblina
const FOG_COLOR = 0xb4bcc6;
const FOG_DENSITY = 0.0068;   // más alto = más niebla
scene.fog = new THREE.FogExp2(FOG_COLOR, FOG_DENSITY);

// HDRI de fondo (cielo nocturno con luna)
new RGBELoader().load(
  './source/Dark_Night_Sky_With_Moon_2K.hdr',
  (hdr) => {
    hdr.mapping = THREE.EquirectangularReflectionMapping;
    scene.background = hdr;           // cielo visible
    scene.environment = hdr;          // reflejos en Jaeger, Otachi y océano
    scene.backgroundIntensity = 0.9;  // brillo del cielo
    scene.environmentIntensity = 0.5; // fuerza de los reflejos
  },
  undefined,
  (err) => console.warn('No se pudo cargar el HDRI:', err)
);

const camera = new THREE.PerspectiveCamera(62, window.innerWidth / window.innerHeight, 0.8, 500);
camera.position.set(11, 16, 50);

// Cámara Orbital
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.48;
controls.minDistance = 10;
controls.maxDistance = 80;
controls.target.set(0, 10, 14);
controls.enabled = true;

// Cámara Primera Persona (Cabina)
const pointerControls = new PointerLockControls(camera, document.body);
camera.rotation.order = 'YXZ';

const hemiLight = new THREE.HemisphereLight(0x9be5ff, 0x163054, 1.75);
scene.add(hemiLight);

const cameraSideLight = new THREE.DirectionalLight(0xe1f5fe, 2.6);
cameraSideLight.position.set(22, 48, 58);
cameraSideLight.castShadow = true;
cameraSideLight.shadow.mapSize.set(2048, 2048);
scene.add(cameraSideLight);

const frontRimLight = new THREE.DirectionalLight(0x00e5ff, 2.0);
frontRimLight.position.set(-30, 32, -55);
scene.add(frontRimLight);

// ---- Utilidades de generación procedural ----
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// El agua le llega a la espinilla al Jaeger (mide 18). La costa queda por encima del agua.
const WATER_Y = 3.0;
const LAND_Y = 3.6;

// Fondo marino oscuro (se ve apenas a través del agua)
const seabed = new THREE.Mesh(
  new THREE.PlaneGeometry(420, 420),
  new THREE.MeshStandardMaterial({ color: 0x020b16, roughness: 1, metalness: 0 })
);
seabed.rotation.x = -Math.PI / 2;
seabed.position.y = -0.4;
scene.add(seabed);

// Rizado del agua con un mapa de normales (continuo, no depende de los triángulos de la malla).
// Pon WATER_RIPPLE_STRENGTH = 0 para dejar el agua completamente lisa.
const WATER_RIPPLE_STRENGTH = 0.7;

function makeWaterNormalTexture() {
  const N = 256;
  const c = document.createElement('canvas');
  c.width = c.height = N;
  const g = c.getContext('2d');
  const img = g.createImageData(N, N);
  // [frecuencia en x, frecuencia en y, amplitud, fase]: frecuencias enteras para que el patrón repita sin costuras
  const waves = [[3, 2, 1.0, 0.3], [5, -4, 0.7, 1.7], [7, 6, 0.45, 2.9], [2, 9, 0.5, 4.1], [11, 3, 0.25, 5.3]];
  const TWO_PI = Math.PI * 2;
  const SLOPE = 0.012;
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const u = x / N, v = y / N;
      let dx = 0, dy = 0;
      for (const [kx, ky, a, ph] of waves) {
        const cs = Math.cos(TWO_PI * (kx * u + ky * v) + ph) * a * TWO_PI;
        dx += cs * kx;
        dy += cs * ky;
      }
      let nx = -dx * SLOPE, ny = -dy * SLOPE, nz = 1;
      const l = Math.hypot(nx, ny, nz);
      nx /= l; ny /= l; nz /= l;
      const i = (y * N + x) * 4;
      img.data[i] = (nx * 0.5 + 0.5) * 255;
      img.data[i + 1] = (ny * 0.5 + 0.5) * 255;
      img.data[i + 2] = (nz * 0.5 + 0.5) * 255;
      img.data[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(26, 26);
  t.anisotropy = 8;
  return t;
}
const waterNormal = makeWaterNormalTexture();

// Océano animado: es el "piso" del juego, cubre las piernas
const oceanGeo = new THREE.PlaneGeometry(360, 360, 72, 72);
oceanGeo.rotateX(-Math.PI / 2);
const oceanMat = new THREE.MeshStandardMaterial({
  color: 0x0a2c4d,
  metalness: 0.55,
  roughness: 0.2,
  normalMap: waterNormal,
  normalScale: new THREE.Vector2(WATER_RIPPLE_STRENGTH, WATER_RIPPLE_STRENGTH),
  transparent: true,
  opacity: 0.84
});
const ocean = new THREE.Mesh(oceanGeo, oceanMat);
ocean.position.y = WATER_Y;
ocean.receiveShadow = true;
scene.add(ocean);
const oceanBasePos = oceanGeo.attributes.position.array.slice();

// Anillo de espuma alrededor de los pies (Jaeger y Kaiju)
function makeWaterRing(inner, outer) {
  const geo = new THREE.RingGeometry(inner, outer, 56);
  geo.rotateX(-Math.PI / 2);
  return new THREE.Mesh(
    geo,
    new THREE.MeshBasicMaterial({
      color: 0xbfe9ff,
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
      side: THREE.DoubleSide
    })
  );
}

// ---- Texturas procedurales (concreto, asfalto y fachadas con ventanas) ----
function makeConcreteTexture() {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 256;
  const g = c.getContext('2d');
  const rnd = mulberry32(42);
  g.fillStyle = '#2b3648';
  g.fillRect(0, 0, 512, 256);
  for (let i = 0; i < 2200; i++) {
    g.fillStyle = rnd() > 0.5 ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.10)';
    g.fillRect(rnd() * 512, rnd() * 256, 1 + rnd() * 2, 1 + rnd() * 2);
  }
  g.fillStyle = 'rgba(0,0,0,0.35)';
  g.fillRect(0, 0, 3, 256);
  g.fillRect(254, 0, 3, 256);
  g.fillRect(0, 44, 512, 3);
  g.fillStyle = 'rgba(255,255,255,0.06)';
  g.fillRect(0, 47, 512, 2);
  // franja de advertencia en la base
  for (let x = -40; x < 520; x += 32) {
    g.fillStyle = 'rgba(214,170,30,0.55)';
    g.beginPath();
    g.moveTo(x, 236); g.lineTo(x + 16, 236); g.lineTo(x + 4, 256); g.lineTo(x - 12, 256);
    g.closePath(); g.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

function makeGroundTexture() {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 512;
  const g = c.getContext('2d');
  const rnd = mulberry32(7);
  g.fillStyle = '#0c1522';
  g.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 3000; i++) {
    g.fillStyle = rnd() > 0.5 ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.12)';
    g.fillRect(rnd() * 512, rnd() * 512, 1 + rnd() * 2, 1 + rnd() * 2);
  }
  g.fillStyle = '#1b2a40';
  for (let p = 0; p <= 512; p += 128) {
    g.fillRect(p, 0, 4, 512);
    g.fillRect(0, p, 512, 4);
  }
  g.fillStyle = 'rgba(201,162,39,0.55)';
  for (let x = 0; x < 512; x += 64) g.fillRect(x + 8, 254, 36, 4);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

function makeFacadeTextures(seed, palette, litProb) {
  const COLS = 8, ROWS = 16, CELL = 32;
  const rnd = mulberry32(seed);
  const cMap = document.createElement('canvas');
  const cEm = document.createElement('canvas');
  cMap.width = cEm.width = COLS * CELL;
  cMap.height = cEm.height = ROWS * CELL;
  const g = cMap.getContext('2d');
  const e = cEm.getContext('2d');

  const grad = g.createLinearGradient(0, 0, 0, cMap.height);
  grad.addColorStop(0, '#1b2840');
  grad.addColorStop(1, '#0f1a2c');
  g.fillStyle = grad;
  g.fillRect(0, 0, cMap.width, cMap.height);
  e.fillStyle = '#000';
  e.fillRect(0, 0, cEm.width, cEm.height);

  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const x = c * CELL, y = r * CELL;
      g.fillStyle = '#0b1322';
      g.fillRect(x, y, CELL, 4);
      g.fillRect(x, y, 4, CELL);
      if (rnd() < litProb) {
        const col = palette[Math.floor(rnd() * palette.length)];
        g.globalAlpha = 0.55;
        g.fillStyle = col;
        g.fillRect(x + 7, y + 8, CELL - 14, CELL - 16);
        g.globalAlpha = 1;
        e.fillStyle = col;
        e.fillRect(x + 7, y + 8, CELL - 14, CELL - 16);
      } else {
        g.fillStyle = '#0a1a2e';
        g.fillRect(x + 7, y + 8, CELL - 14, CELL - 16);
        g.fillStyle = 'rgba(120,180,230,0.12)';
        g.fillRect(x + 7, y + 8, CELL - 14, 5);
      }
    }
  }

  const map = new THREE.CanvasTexture(cMap);
  const emissive = new THREE.CanvasTexture(cEm);
  [map, emissive].forEach((t) => {
    t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 4;
  });
  return { map, emissive, COLS, ROWS };
}

const FACADE_VARIANTS = [
  makeFacadeTextures(101, ['#ffd27a', '#ffbe5c', '#fff0c0'], 0.45),
  makeFacadeTextures(202, ['#7fe9ff', '#a8f0ff', '#5ec8ff'], 0.40),
  makeFacadeTextures(303, ['#ffd27a', '#7fe9ff', '#ff9acb', '#c9ffd0'], 0.35)
];
const facadeMatCache = new Map();

// Material de fachada con un número entero de ventanas (cols x rows)
function getFacadeMaterial(variant, cols, rows) {
  const key = `${variant}|${cols}|${rows}`;
  if (facadeMatCache.has(key)) return facadeMatCache.get(key);
  const v = FACADE_VARIANTS[variant];
  const map = v.map.clone();
  const em = v.emissive.clone();
  [map, em].forEach((t) => {
    t.repeat.set(cols / v.COLS, rows / v.ROWS);
    t.needsUpdate = true;
  });
  const mat = new THREE.MeshStandardMaterial({
    map,
    emissiveMap: em,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: 1.15,
    roughness: 0.7,
    metalness: 0.3
  });
  facadeMatCache.set(key, mat);
  return mat;
}

const roofMat = new THREE.MeshStandardMaterial({ color: 0x0a111c, roughness: 0.9, metalness: 0.2 });
const antennaMat = new THREE.MeshStandardMaterial({ color: 0x3a4658, roughness: 0.6, metalness: 0.6 });
const beaconMat = new THREE.MeshBasicMaterial({ color: 0xff5252 });

// ---- Costa: terreno firme detrás del muro ----
const groundTex = makeGroundTexture();
groundTex.repeat.set(380 / 48, 112 / 48);
const concreteSide = new THREE.MeshStandardMaterial({ color: 0x1b2636, roughness: 0.85, metalness: 0.2 });
const land = new THREE.Mesh(
  new THREE.BoxGeometry(380, LAND_Y + 2, 112),
  [
    concreteSide, concreteSide,
    new THREE.MeshStandardMaterial({ map: groundTex, roughness: 0.9, metalness: 0.15 }),
    concreteSide, concreteSide, concreteSide
  ]
);
land.position.set(0, LAND_Y - (LAND_Y + 2) / 2, 68 + 56);
land.receiveShadow = true;
scene.add(land);

// ---- Muro costero con torres de vigilancia ----
const wallGroup = new THREE.Group();
const wallTex = makeConcreteTexture();
wallTex.repeat.set(14, 1);
const mainWall = new THREE.Mesh(
  new THREE.BoxGeometry(280, 14, 8),
  new THREE.MeshStandardMaterial({ map: wallTex, roughness: 0.85, metalness: 0.2 })
);
mainWall.position.set(0, LAND_Y + 7, 72);
mainWall.receiveShadow = true;
wallGroup.add(mainWall);

const wallStrip = new THREE.Mesh(
  new THREE.BoxGeometry(280, 0.6, 0.6),
  new THREE.MeshBasicMaterial({ color: 0x00e5ff })
);
wallStrip.position.set(0, LAND_Y + 14.3, 68.2);
wallGroup.add(wallStrip);

for (let i = -126; i <= 126; i += 28) {
  const towerMat = getFacadeMaterial(1, 2, 6);
  const tower = new THREE.Mesh(
    new THREE.BoxGeometry(7, 26, 9),
    [towerMat, towerMat, roofMat, roofMat, towerMat, towerMat]
  );
  tower.position.set(i, LAND_Y + 13, 72);
  wallGroup.add(tower);

  const collar = new THREE.Mesh(
    new THREE.BoxGeometry(7.4, 0.5, 9.4),
    new THREE.MeshBasicMaterial({ color: 0x00e5ff })
  );
  collar.position.set(i, LAND_Y + 26.2, 72);
  wallGroup.add(collar);

  const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.7, 8, 8), beaconMat);
  beacon.position.set(i, LAND_Y + 27.4, 72);
  wallGroup.add(beacon);
}
scene.add(wallGroup);

// ---- Ciudad: edificios con ventanas iluminadas, escalonados y con antenas ----
const cityGroup = new THREE.Group();
const cityRnd = mulberry32(777);

function addBuilding(x, z, w, d, h, variant) {
  const tiers = h > 55 ? 3 : h > 32 ? 2 : 1;
  const share = tiers === 3 ? [0.55, 0.3, 0.15] : tiers === 2 ? [0.68, 0.32] : [1];
  let y = LAND_Y;
  let tw = w, td = d;
  for (let t = 0; t < tiers; t++) {
    const th = h * share[t];
    const cols = Math.max(2, Math.round(tw / 3.8));
    const rows = Math.max(2, Math.round(th / 4.2));
    const sideMat = getFacadeMaterial(variant, cols, rows);
    const m = new THREE.Mesh(
      new THREE.BoxGeometry(tw, th, td),
      [sideMat, sideMat, roofMat, roofMat, sideMat, sideMat]
    );
    m.position.set(x, y + th / 2, z);
    cityGroup.add(m);
    y += th;
    tw *= 0.78;
    td *= 0.78;
  }
  // equipo en la azotea
  const unit = new THREE.Mesh(new THREE.BoxGeometry(tw * 0.5, 2, td * 0.5), roofMat);
  unit.position.set(x, y + 1, z);
  cityGroup.add(unit);
  // antena con baliza roja en los edificios altos
  if (h > 40 && cityRnd() > 0.35) {
    const ant = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.3, 9, 6), antennaMat);
    ant.position.set(x, y + 4.5, z);
    cityGroup.add(ant);
    const bc = new THREE.Mesh(new THREE.SphereGeometry(0.55, 8, 8), beaconMat);
    bc.position.set(x, y + 9.2, z);
    cityGroup.add(bc);
  }
}

function buildRow(zBase, zJitter, xFrom, xTo, wR, dR, hR, gap) {
  let x = xFrom;
  while (x < xTo) {
    const w = wR[0] + cityRnd() * (wR[1] - wR[0]);
    const d = dR[0] + cityRnd() * (dR[1] - dR[0]);
    const h = hR[0] + cityRnd() * (hR[1] - hR[0]);
    const variant = Math.floor(cityRnd() * 3);
    addBuilding(x + w / 2, zBase + (cityRnd() - 0.5) * zJitter, w, d, h, variant);
    x += w + gap + cityRnd() * 3;
  }
}
buildRow(90, 6, -170, 170, [11, 17], [12, 16], [22, 52], 2);
buildRow(116, 10, -175, 175, [14, 22], [14, 20], [45, 92], 3);
buildRow(148, 12, -190, 190, [18, 28], [16, 24], [70, 125], 4);
scene.add(cityGroup);

// Lluvia (líneas finas en lugar de puntos cuadrados)
const rainCount = 1200;
const RAIN_LEN = 1.8;
const rainGeo = new THREE.BufferGeometry();
const rainPositions = new Float32Array(rainCount * 6);
for (let i = 0; i < rainCount; i++) {
  const x = (Math.random() - 0.5) * 200;
  const y = Math.random() * 80;
  const z = (Math.random() - 0.5) * 200;
  const b = i * 6;
  rainPositions[b] = x;
  rainPositions[b + 1] = y;
  rainPositions[b + 2] = z;
  rainPositions[b + 3] = x;
  rainPositions[b + 4] = y + RAIN_LEN;
  rainPositions[b + 5] = z;
}
rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPositions, 3));
const rainLines = new THREE.LineSegments(
  rainGeo,
  new THREE.LineBasicMaterial({ color: 0x80d8ff, transparent: true, opacity: 0.35 })
);
rainLines.frustumCulled = false;
scene.add(rainLines);

// ==========================================
// 3. JAEGER Y RIG PESADO ESTABLE
// ==========================================
const jaegerRoot = new THREE.Group();
jaegerRoot.position.set(0, 0, 14);
scene.add(jaegerRoot);

const jaegerLight = new THREE.PointLight(0x80d8ff, 65, 38, 1.3);
jaegerLight.position.set(0, 14, -6);
jaegerRoot.add(jaegerLight);

const punchFlash = new THREE.Mesh(
  new THREE.SphereGeometry(1.5, 12, 12),
  new THREE.MeshBasicMaterial({ color: 0xff9100, transparent: true, opacity: 0 })
);
jaegerRoot.add(punchFlash);

const blockShield = new THREE.Mesh(
  new THREE.SphereGeometry(8.5, 20, 16, 0, Math.PI, 0, Math.PI),
  new THREE.MeshBasicMaterial({
    color: 0x00e5ff,
    wireframe: true,
    transparent: true,
    opacity: 0
  })
);
blockShield.position.set(0, 10, -2);
blockShield.rotation.y = Math.PI;
jaegerRoot.add(blockShield);


let loadedModel = null;
let fallbackRig = null;
let boneRig = null;
let hiddenHeadMeshes = [];

const _jqA = new THREE.Quaternion();
const _jqB = new THREE.Quaternion();

function rotateBoneSafe(bone, pitchX = 0, yawY = 0, rollZ = 0, blend = 1.0) {
  if (!bone || !bone.userData.restQuat || !bone.userData.axisX) return;

  _jqA.setFromAxisAngle(bone.userData.axisY, yawY);
  _jqB.setFromAxisAngle(bone.userData.axisX, pitchX);
  _jqA.multiply(_jqB);
  _jqB.setFromAxisAngle(bone.userData.axisZ, rollZ);
  _jqA.multiply(_jqB);

  const targetQuat = bone.userData.restQuat.clone().premultiply(_jqA);
  if (blend < 1.0) {
    bone.quaternion.slerp(targetQuat, blend);
  } else {
    bone.quaternion.copy(targetQuat);
  }
}

function setCockpitHeadHidden(hide) {
  if (hide) {
    hiddenHeadMeshes = [];
    if (!loadedModel) return;
    const tmpBox = new THREE.Box3();
    loadedModel.traverse((child) => {
      if (child.isMesh) {
        tmpBox.setFromObject(child);
        const topY = tmpBox.max.y - jaegerRoot.position.y;
        const nameMatch = /(head|helm|helmet|visor|eye|face|cap)/i.test(child.name);
        if (nameMatch || topY > 14.3) {
          child.userData._prevVisible = child.visible;
          child.visible = false;
          hiddenHeadMeshes.push(child);
        }
      }
    });
  } else {
    hiddenHeadMeshes.forEach((m) => {
      m.visible = m.userData.permanentHide ? false : (m.userData._prevVisible !== undefined ? m.userData._prevVisible : true);
    });
    hiddenHeadMeshes = [];
  }
}

function buildBoneRig(fbxObject) {
  jaegerRoot.updateMatrixWorld(true);
  const allBones = [];
  fbxObject.traverse((node) => {
    if (node.isBone) {
      const wp = new THREE.Vector3();
      const wq = new THREE.Quaternion();
      node.getWorldPosition(wp);
      node.getWorldQuaternion(wq);
      node.userData.initWorldPos = wp;
      node.userData.restWorldQuat = wq;
      node.userData.restQuat = node.quaternion.clone();

      const parentQ = new THREE.Quaternion();
      if (node.parent) {
        node.parent.updateWorldMatrix(true, false);
        node.parent.getWorldQuaternion(parentQ);
      }
      const parentQInv = parentQ.clone().invert();
      node.userData.axisX = new THREE.Vector3(1, 0, 0).applyQuaternion(parentQInv);
      node.userData.axisY = new THREE.Vector3(0, 1, 0).applyQuaternion(parentQInv);
      node.userData.axisZ = new THREE.Vector3(0, 0, 1).applyQuaternion(parentQInv);

      allBones.push(node);
    }
  });

  if (allBones.length === 0) return null;

  const ignoreRegex = /(thumb|index|middle|ring|pinky|finger|toe|end|nub|twist|roll|weapon|sword|piston|hydraulic|armor|plate|pad|ik|pole|target|helper|dummy)/i;
  const isValidBone = (b) => b && b.isBone && !ignoreRegex.test(b.name);

  function getLongestBoneChain(startBone, maxDepth = 5) {
    const chain = [startBone];
    let curr = startBone;
    for (let step = 0; step < maxDepth; step++) {
      const boneChildren = curr.children.filter(isValidBone);
      if (boneChildren.length === 0) break;
      let bestChild = null;
      let bestDist = -1;
      for (const ch of boneChildren) {
        const d = curr.userData.initWorldPos.distanceTo(ch.userData.initWorldPos);
        if (d > bestDist) { bestDist = d; bestChild = ch; }
      }
      if (!bestChild || bestDist < 0.25) break;
      chain.push(bestChild);
      curr = bestChild;
    }
    return chain;
  }

  const rig = {
    count: allBones.length,
    hips: null,
    spines: [],
    head: null,
    leftArm: null,
    rightArm: null,
    leftForeArm: null,
    rightForeArm: null,
    leftThigh: null,
    rightThigh: null,
    leftCalf: null,
    rightCalf: null
  };

  const leftTag = /(^|[\s._-])(left|l|lf)([\s._-]|$)/i;
  const rightTag = /(^|[\s._-])(right|r|rt)([\s._-]|$)/i;
  const getSide = (b) => {
    if (leftTag.test(b.name) && !rightTag.test(b.name)) return 'L';
    if (rightTag.test(b.name) && !leftTag.test(b.name)) return 'R';
    return b.userData.initWorldPos.x < 0 ? 'L' : 'R';
  };

  for (const bone of allBones) {
    if (!isValidBone(bone)) continue;
    const name = bone.name.toLowerCase();
    const side = getSide(bone);

    if (/(thigh|upleg|up_leg|upperleg|upper_leg|femur)/.test(name) && !/(calf|foot|toe)/.test(name)) {
      if (side === 'L' && !rig.leftThigh) rig.leftThigh = bone;
      if (side === 'R' && !rig.rightThigh) rig.rightThigh = bone;
    } else if (/(calf|lowerleg|lower_leg|shin|knee|tibia)/.test(name)) {
      if (side === 'L' && !rig.leftCalf) rig.leftCalf = bone;
      if (side === 'R' && !rig.rightCalf) rig.rightCalf = bone;
    }
  }

  if (!rig.leftThigh || !rig.rightThigh) {
    let bestL = [], bestR = [], scoreL = -1, scoreR = -1;
    for (const bone of allBones) {
      if (!isValidBone(bone)) continue;
      const p = bone.userData.initWorldPos;
      if (p.y < 6.0 || p.y > 11.5 || Math.abs(p.x) < 0.2 || Math.abs(p.x) > 4.0) continue;
      const chain = getLongestBoneChain(bone, 4);
      if (chain.length < 2) continue;
      const dropY = p.y - chain[chain.length - 1].userData.initWorldPos.y;
      const sc = dropY + (/(leg|hip|thigh)/i.test(bone.name) ? 3.0 : 0);
      if (p.x < 0 && dropY > 3.5 && sc > scoreL) { scoreL = sc; bestL = chain; }
      else if (p.x > 0 && dropY > 3.5 && sc > scoreR) { scoreR = sc; bestR = chain; }
    }
    if (bestL.length >= 2) { rig.leftThigh = bestL[0]; rig.leftCalf = bestL[1]; }
    if (bestR.length >= 2) { rig.rightThigh = bestR[0]; rig.rightCalf = bestR[1]; }
  }

  let bestLArm = [], bestRArm = [], scoreLArm = -1, scoreRArm = -1;
  for (const bone of allBones) {
    if (!isValidBone(bone)) continue;
    const p = bone.userData.initWorldPos;
    if (p.y < 11.5 || p.y > 16.0 || Math.abs(p.x) < 0.8 || Math.abs(p.x) > 4.8) continue;
    const chain = getLongestBoneChain(bone, 5);
    if (chain.length < 2) continue;
    const span = p.distanceTo(chain[chain.length - 1].userData.initWorldPos);
    const sc = span + (/(arm|shoulder|clavicle|bicep|humerus)/i.test(bone.name) ? 3.0 : 0);
    if (p.x < 0 && span > 2.8 && sc > scoreLArm) { scoreLArm = sc; bestLArm = chain; }
    else if (p.x > 0 && span > 2.8 && sc > scoreRArm) { scoreRArm = sc; bestRArm = chain; }
  }

  if (bestLArm.length >= 2) {
    const startIdx = bestLArm.length >= 3 && Math.abs(bestLArm[0].userData.initWorldPos.x) < 2.35 ? 1 : 0;
    rig.leftArm = bestLArm[startIdx];
    rig.leftForeArm = bestLArm[startIdx + 1] || null;
  }
  if (bestRArm.length >= 2) {
    const startIdx = bestRArm.length >= 3 && Math.abs(bestRArm[0].userData.initWorldPos.x) < 2.35 ? 1 : 0;
    rig.rightArm = bestRArm[startIdx];
    rig.rightForeArm = bestRArm[startIdx + 1] || null;
  }

  for (const bone of allBones) {
    if (!isValidBone(bone)) continue;
    const p = bone.userData.initWorldPos;
    if (Math.abs(p.x) > 0.55) continue;
    const name = bone.name.toLowerCase();
    if (!rig.hips && (/(pelvis|hips|hip)/.test(name) || (p.y >= 8.2 && p.y <= 10.6))) rig.hips = bone;
    else if (p.y > 10.6 && p.y <= 14.8 && /(spine|chest|torso|abdomen|bone)/.test(name)) rig.spines.push(bone);
    else if (!rig.head && p.y > 14.8 && p.y <= 16.8) rig.head = bone;
  }

  return rig;
}

function buildFallbackJaeger() {
  const group = new THREE.Group();
  const armorMat = new THREE.MeshStandardMaterial({ color: 0x1d4e89, metalness: 0.75, roughness: 0.3 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x162233, metalness: 0.8, roughness: 0.4 });
  const glowMat = new THREE.MeshStandardMaterial({ color: 0x00e5ff, emissive: 0x00e5ff, emissiveIntensity: 2.5 });

  const leftLegPivot = new THREE.Group();
  leftLegPivot.position.set(-2.1, 8.2, 0);
  const lLeg = new THREE.Mesh(new THREE.BoxGeometry(2.3, 8.2, 2.7), armorMat);
  lLeg.position.set(0, -4.1, 0);
  leftLegPivot.add(lLeg);
  group.add(leftLegPivot);

  const rightLegPivot = new THREE.Group();
  rightLegPivot.position.set(2.1, 8.2, 0);
  const rLeg = new THREE.Mesh(new THREE.BoxGeometry(2.3, 8.2, 2.7), armorMat);
  rLeg.position.set(0, -4.1, 0);
  rightLegPivot.add(rLeg);
  group.add(rightLegPivot);

  const torso = new THREE.Mesh(new THREE.BoxGeometry(6.4, 6.2, 3.8), armorMat);
  torso.position.set(0, 11.2, 0);
  group.add(torso);

  const core = new THREE.Mesh(new THREE.CylinderGeometry(1.15, 1.15, 0.6, 20), glowMat);
  core.rotation.x = Math.PI / 2;
  core.position.set(0, 11.5, -1.85);
  group.add(core);

  const head = new THREE.Mesh(new THREE.BoxGeometry(2.2, 2.1, 2.3), armorMat);
  head.name = 'HeadFallback';
  head.position.set(0, 15.6, 0);
  group.add(head);

  const leftArmPivot = new THREE.Group();
  leftArmPivot.position.set(-4.4, 13.5, 0);
  const lArm = new THREE.Mesh(new THREE.BoxGeometry(2.0, 7.2, 2.2), darkMat);
  lArm.position.set(0, -3.2, 0);
  leftArmPivot.add(lArm);
  group.add(leftArmPivot);

  const rightArmPivot = new THREE.Group();
  rightArmPivot.position.set(4.4, 13.5, 0);
  const rArm = new THREE.Mesh(new THREE.BoxGeometry(2.0, 7.2, 2.2), darkMat);
  rArm.position.set(0, -3.2, 0);
  rightArmPivot.add(rArm);
  group.add(rightArmPivot);

  fallbackRig = { leftArmPivot, rightArmPivot, leftLegPivot, rightLegPivot, torso };
  return group;
}

// ---- Piezas del Jaeger que se ven flotando (parte trasera del casco) ----
// Si todavía ves la pieza, mira en la consola (F12) la lista "MALLAS CERCA DEL CASCO"
// y agrega aquí el nombre de la malla, por ejemplo: /(braid|cable|backpack)/i
const JAEGER_HIDE_NAMES = /(back_?helm|helm_?back|rear_?helm|braid|cable|hose|ponytail)/i;
// Oculta también cualquier pieza pequeña pegada a la parte trasera de la cabeza
const JAEGER_HIDE_REAR_HEAD_PARTS = true;

function hideFloatingJaegerParts(fbxObject) {
  fbxObject.updateMatrixWorld(true);
  const tmpBox = new THREE.Box3();
  const c = new THREE.Vector3();
  const sz = new THREE.Vector3();
  const nearHead = [];

  fbxObject.traverse((child) => {
    if (!child.isMesh) return;
    tmpBox.setFromObject(child);
    tmpBox.getCenter(c);
    tmpBox.getSize(sz);
    const small = Math.max(sz.x, sz.y, sz.z) < 6.5;
    const highUp = c.y > 14.0;                 // zona de cabeza / nuca (el modelo mide 18)
    const behind = c.z > 0.9;                  // el frente del Jaeger apunta a -Z
    const centered = Math.abs(c.x) < 1.6;      // solo piezas en el centro: así no toca brazos ni codos
    if (c.y > 12.0) nearHead.push({ nombre: child.name, x: +c.x.toFixed(2), y: +c.y.toFixed(2), z: +c.z.toFixed(2), tam: +Math.max(sz.x, sz.y, sz.z).toFixed(2) });

    const byName = JAEGER_HIDE_NAMES.test(child.name);
    const byPlace = JAEGER_HIDE_REAR_HEAD_PARTS && small && highUp && behind && centered;
    if (byName || byPlace) {
      child.visible = false;
      child.userData.permanentHide = true;
    }
  });

  if (nearHead.length) {
    console.info('MALLAS CERCA DEL CASCO (si queda alguna pieza flotando, usa su nombre en JAEGER_HIDE_NAMES):');
    console.table(nearHead);
  }
}

function setJaegerMesh(object3D, labelText) {
  if (!object3D) return;
  if (loadedModel) jaegerRoot.remove(loadedModel);
  loadedModel = object3D;
  jaegerRoot.add(loadedModel);
  document.getElementById('model-status').textContent = labelText;
  if (state.cameraMode === 'cockpit') setCockpitHeadHidden(true);
}

function normalizeAndApplyTextures(fbxObject, diffuseTex, emissionTex, sourceLabel) {
  try {
    const box = new THREE.Box3().setFromObject(fbxObject);
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.y, 0.001);
    const scale = 18 / maxDim;
    fbxObject.scale.setScalar(scale);

    const scaledBox = new THREE.Box3().setFromObject(fbxObject);
    const center = scaledBox.getCenter(new THREE.Vector3());
    fbxObject.position.set(-center.x, -scaledBox.min.y, -center.z);
    fbxObject.userData.baseY = fbxObject.position.y;

    fbxObject.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
        child.frustumCulled = false;
        child.material = new THREE.MeshStandardMaterial({
          map: diffuseTex || null,
          emissiveMap: emissionTex || null,
          emissive: new THREE.Color(0x00e5ff),
          emissiveIntensity: emissionTex ? 2.8 : 0.0,
          metalness: 0.58,
          roughness: 0.35
        });
      }
    });

    fallbackRig = null;
    boneRig = buildBoneRig(fbxObject);
    hideFloatingJaegerParts(fbxObject);
    const statusTag = boneRig && boneRig.leftThigh && boneRig.leftArm ? 'BRAZOS + PIERNAS ACTIVOS' : 'ESQUELETO ACTIVO';
    setJaegerMesh(fbxObject, `${sourceLabel} (${statusTag})`);
  } catch (err) {
    console.warn('Fallo al normalizar FBX, manteniendo Jaeger base.', err);
    boneRig = null;
    setJaegerMesh(buildFallbackJaeger(), 'MODELO: GIPSY MK-III (BASE)');
  }
}

async function tryAutoLoadProjectModel() {
  const texLoader = new THREE.TextureLoader();
  const fbxLoader = new FBXLoader();

  const loadTex = (url) =>
    new Promise((resolve) => {
      texLoader.load(
        url,
        (t) => {
          t.colorSpace = THREE.SRGBColorSpace;
          resolve(t);
        },
        undefined,
        () => resolve(null)
      );
    });

  const [diffuseTex, emissionTex] = await Promise.all([
    loadTex('./textures/GipsyDanger_Diffuse.png'),
    loadTex('./textures/GipsyDanger_Emission.png')
  ]);

  const candidateFbxPaths = [
    './source/GipsyDangerFBX/GipsyDanger.fbx',
    './source/GipsyDangerFBX/gipsy_danger.fbx',
    './source/GipsyDangerFBX/Gipsy_Danger.fbx',
    './source/GipsyDangerFBX/gipsyDanger.fbx',
    './source/GipsyDangerFBX/Gipsy Danger.fbx',
    './source/GipsyDanger.fbx',
    './source/gipsy_danger.fbx',
    './models/GipsyDanger.fbx',
    './models/gipsy_danger.fbx'
  ];

  for (const fbxPath of candidateFbxPaths) {
    try {
      const fbx = await fbxLoader.loadAsync(fbxPath);
      if (fbx) {
        normalizeAndApplyTextures(fbx, diffuseTex, emissionTex, 'GIPSY DANGER FBX');
        return;
      }
    } catch (_) {
      // Intenta con la siguiente ruta
    }
  }
}

async function handleUserFiles(fileList) {
  const files = Array.from(fileList);
  const texLoader = new THREE.TextureLoader();
  let diffuseTex = null, emissionTex = null, fbxBuffer = null;

  const parseImageFile = (file) => new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    texLoader.load(url, (tex) => { tex.colorSpace = THREE.SRGBColorSpace; resolve(tex); });
  });

  for (const file of files) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.fbx')) {
      fbxBuffer = await file.arrayBuffer();
    } else if (lower.includes('diffuse')) {
      diffuseTex = await parseImageFile(file);
    } else if (lower.includes('emission')) {
      emissionTex = await parseImageFile(file);
    }
  }

  if (fbxBuffer) {
    const loader = new FBXLoader();
    const fbx = loader.parse(fbxBuffer, './textures/');
    normalizeAndApplyTextures(fbx, diffuseTex, emissionTex, 'GIPSY DANGER FBX');
    showBanner('ESQUELETO 3D Y ARTICULACIONES ACTIVADOS');
  }
}

document.getElementById('file-loader').addEventListener('change', (e) => handleUserFiles(e.target.files));
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  if (e.dataTransfer.files.length) handleUserFiles(e.dataTransfer.files);
});

// ==========================================
// 3B. CARGADOR DE OTACHI (SOURCE + TEXTURES)
// ==========================================
const OTACHI_BASE_PATH = './models/otachi-yes-rigged-bone-pacific-rim';
const OTACHI_SPEC = {
  id: 'otachi',
  label: 'OTACHI // CAT-IV',
  height: 16.0,
  hp: 185,
  speed: 8.5,
  meleeRange: 18.5,
  rangedChance: 0.35,
  damage: 16,
  accentColor: 0x76ff03,
  score: 750
};

// Ajustes de orientación del modelo FBX de Otachi:
//  - Si se ve acostado, usa OTACHI_ROT_X = -Math.PI / 2
//  - Si se ve de espaldas, usa OTACHI_FACING_Y = Math.PI
//  - Si se ve de lado, prueba Math.PI / 2 o -Math.PI / 2
const OTACHI_ROT_X = 0;
const OTACHI_FACING_Y = 0;

let otachiTemplate = null;

async function preloadOtachiModel() {
  const texLoader = new THREE.TextureLoader();
  const fbxLoader = new FBXLoader();

  const loadTex = (url, isColor = true) =>
    new Promise((resolve) => {
      texLoader.load(
        url,
        (t) => {
          if (isColor) t.colorSpace = THREE.SRGBColorSpace;
          resolve(t);
        },
        undefined,
        () => resolve(null)
      );
    });

  const diffuseCandidates = [
    `${OTACHI_BASE_PATH}/textures/Otachi_Diffuse.png`,
    `${OTACHI_BASE_PATH}/source/PRTVGOtachiFBX/Otachi_Diffuse.png`
  ];

  const emissiveCandidates = [
    `${OTACHI_BASE_PATH}/textures/Otachi_Emission.png`,
    `${OTACHI_BASE_PATH}/source/PRTVGOtachiFBX/Otachi_Emission.png`
  ];

  const normalCandidates = [
    `${OTACHI_BASE_PATH}/textures/Otachi_Normal.png`,
    `${OTACHI_BASE_PATH}/source/PRTVGOtachiFBX/Otachi_Normal.png`
  ];

  let diffuseTex = null;
  for (const url of diffuseCandidates) {
    diffuseTex = await loadTex(url, true);
    if (diffuseTex) break;
  }

  let emissiveTex = null;
  for (const url of emissiveCandidates) {
    emissiveTex = await loadTex(url, true);
    if (emissiveTex) break;
  }

  let normalTex = null;
  for (const url of normalCandidates) {
    normalTex = await loadTex(url, false);
    if (normalTex) break;
  }

  const candidatePaths = [
    `${OTACHI_BASE_PATH}/source/PRTVGOtachiFBX/Otachi_Walking.fbx`,
    `${OTACHI_BASE_PATH}/source/PRTVGOtachiFBX/Otachi_Flying.fbx`
  ];

  for (const path of candidatePaths) {
    try {
      const fbx = await fbxLoader.loadAsync(path);
      if (!fbx) continue;

      fbx.rotation.set(OTACHI_ROT_X, OTACHI_FACING_Y, 0);
      fbx.updateMatrixWorld(true);

      const box = new THREE.Box3().setFromObject(fbx);
      const size = box.getSize(new THREE.Vector3());
      const scale = OTACHI_SPEC.height / Math.max(size.y, 0.001);
      fbx.scale.setScalar(scale);
      fbx.updateMatrixWorld(true);

      const scaledBox = new THREE.Box3().setFromObject(fbx);
      const center = scaledBox.getCenter(new THREE.Vector3());
      fbx.position.set(-center.x, -scaledBox.min.y, -center.z);

      fbx.traverse((child) => {
        if (child.isMesh) {
          child.castShadow = true;
          child.receiveShadow = true;
          child.frustumCulled = false;

          const existingMap = Array.isArray(child.material)
            ? child.material[0]?.map
            : child.material?.map;

          child.material = new THREE.MeshStandardMaterial({
            map: diffuseTex || existingMap || null,
            emissiveMap: emissiveTex || null,
            emissive: new THREE.Color(emissiveTex ? 0x76ff03 : 0x000000),
            emissiveIntensity: emissiveTex ? 1.5 : 0.0,
            normalMap: normalTex || null,
            roughness: 0.55,
            metalness: 0.25
          });
        }
      });

      // El FBX va dentro de un holder. Los clones se hacen con SkeletonUtils.
      const holder = new THREE.Group();
      holder.add(fbx);
      otachiTemplate = holder;
      console.info('Otachi FBX cargado desde:', path);
      return;
    } catch (err) {
      console.warn('No se pudo cargar:', path, err);
    }
  }
}

const _kqA = new THREE.Quaternion();
const _kqB = new THREE.Quaternion();

function rotateKaijuBone(bone, pitchX = 0, yawY = 0, rollZ = 0, blend = 1.0) {
  if (!bone || !bone.userData.restQuat || !bone.userData.axisX) return;

  _kqA.setFromAxisAngle(bone.userData.axisY, yawY);
  _kqB.setFromAxisAngle(bone.userData.axisX, pitchX);
  _kqA.multiply(_kqB);
  _kqB.setFromAxisAngle(bone.userData.axisZ, rollZ);
  _kqA.multiply(_kqB);

  const targetQuat = bone.userData.restQuat.clone().premultiply(_kqA);
  if (blend < 1.0) {
    bone.quaternion.slerp(targetQuat, blend);
  } else {
    bone.quaternion.copy(targetQuat);
  }
}

// IMPORTANTE: el wrapper debe estar en el origen (sin posición ni rotación)
// cuando se llama a esta función, para que las posiciones de huesos sean locales.
function buildKaijuBoneRig(kaijuWrapper, modelRoot) {
  kaijuWrapper.updateMatrixWorld(true);
  const allBones = [];
  modelRoot.traverse((node) => {
    if (node.isBone) {
      const wp = new THREE.Vector3();
      const wq = new THREE.Quaternion();
      node.getWorldPosition(wp);
      node.getWorldQuaternion(wq);
      node.userData.initWorldPos = wp;
      node.userData.restWorldQuat = wq;
      node.userData.restQuat = node.quaternion.clone();

      const parentQ = new THREE.Quaternion();
      if (node.parent) {
        node.parent.updateWorldMatrix(true, false);
        node.parent.getWorldQuaternion(parentQ);
      }
      const parentQInv = parentQ.clone().invert();
      node.userData.axisX = new THREE.Vector3(1, 0, 0).applyQuaternion(parentQInv);
      node.userData.axisY = new THREE.Vector3(0, 1, 0).applyQuaternion(parentQInv);
      node.userData.axisZ = new THREE.Vector3(0, 0, 1).applyQuaternion(parentQInv);

      allBones.push(node);
    }
  });

  if (allBones.length === 0) return null;

  const box = new THREE.Box3().setFromObject(modelRoot);
  const height = Math.max(box.max.y - box.min.y, 1);

  const ignoreRegex = /(thumb|index|middle|ring|pinky|finger|toe|end|nub|twist|roll|ik|pole|target|helper|dummy)/i;
  const isValidBone = (b) => b && b.isBone && !ignoreRegex.test(b.name);

  const rig = {
    leftArm: null,
    rightArm: null,
    leftForeArm: null,
    rightForeArm: null,
    leftThigh: null,
    rightThigh: null,
    leftCalf: null,
    rightCalf: null,
    torso: null,
    head: null,
    tails: []
  };

  const leftTag = /(left|(^|[\s._\-])l([\s._\-]|$))/i;
  const rightTag = /(right|(^|[\s._\-])r([\s._\-]|$))/i;
  const getSide = (b) => {
    if (leftTag.test(b.name) && !rightTag.test(b.name)) return 'L';
    if (rightTag.test(b.name) && !leftTag.test(b.name)) return 'R';
    return b.userData.initWorldPos.x > 0 ? 'L' : 'R';
  };

  for (const bone of allBones) {
    if (!isValidBone(bone)) continue;
    const name = bone.name.toLowerCase();
    const p = bone.userData.initWorldPos;
    const relY = (p.y - box.min.y) / height;
    const side = getSide(bone);

    if (/tail/.test(name)) {
      rig.tails.push(bone);
    } else if (/(thigh|upleg|upperleg|femur|hindleg|backleg)/.test(name) && !/(calf|foot|toe)/.test(name)) {
      if (side === 'L' && !rig.leftThigh) rig.leftThigh = bone;
      if (side === 'R' && !rig.rightThigh) rig.rightThigh = bone;
    } else if (/(calf|lowerleg|lower_leg|shin|knee|tibia)/.test(name)) {
      if (side === 'L' && !rig.leftCalf) rig.leftCalf = bone;
      if (side === 'R' && !rig.rightCalf) rig.rightCalf = bone;
    } else if (/(forearm|lowerarm|lower_arm|elbow)/.test(name)) {
      if (side === 'L' && !rig.leftForeArm) rig.leftForeArm = bone;
      if (side === 'R' && !rig.rightForeArm) rig.rightForeArm = bone;
    } else if (/(arm|shoulder|humerus|wing|foreleg|frontleg)/.test(name) && !/(hand|wrist|claw)/.test(name)) {
      if (side === 'L' && !rig.leftArm) rig.leftArm = bone;
      if (side === 'R' && !rig.rightArm) rig.rightArm = bone;
    } else if (/(spine|chest|torso|abdomen)/.test(name) && relY > 0.4 && relY < 0.8) {
      if (!rig.torso) rig.torso = bone;
    } else if (/(head|neck|skull)/.test(name) && relY > 0.7) {
      if (!rig.head) rig.head = bone;
    }

    if (relY < 0.52 && Math.abs(p.x) > height * 0.08) {
      if (side === 'L' && !rig.leftThigh) rig.leftThigh = bone;
      if (side === 'R' && !rig.rightThigh) rig.rightThigh = bone;
    }
  }

  return rig;
}

// ==========================================
// 3C. ROCAS CON COLISIÓN (texturas de ./rocas/textures/)
// ==========================================
const ROCK_TEX_DIR = './rocas/textures/';
// Si tus archivos tienen otro nombre, escríbelo aquí (solo el nombre del archivo).
// null = el juego intenta detectarlos solo (revisa la consola F12 para ver cuáles cargó).
const ROCK_TEXTURES = { diffuse: null, normal: null, rough: null };

const JAEGER_RADIUS = 3.4;
const KAIJU_RADIUS = 5.5;
const rocks = [];

async function loadRockTextures() {
  const loader = new THREE.TextureLoader();
  const maxAniso = renderer.capabilities.getMaxAnisotropy();

  const tryLoad = (url, srgb) =>
    new Promise((resolve) => {
      loader.load(
        url,
        (t) => {
          if (srgb) t.colorSpace = THREE.SRGBColorSpace;
          t.wrapS = t.wrapT = THREE.RepeatWrapping;
          t.repeat.set(2, 1.5);
          t.anisotropy = Math.min(8, maxAniso);
          resolve(t);
        },
        undefined,
        () => resolve(null)
      );
    });

  const names = (bases) => {
    const out = [];
    for (const res of ['4k', '2k', '1k'])
      for (const b of bases)
        for (const ext of ['jpg', 'png'])
          out.push(`${b}_${res}.${ext}`);
    return out;
  };

  const firstOf = async (explicit, candidates, srgb) => {
    const list = explicit ? [explicit] : candidates;
    for (const n of list) {
      const t = await tryLoad(ROCK_TEX_DIR + n, srgb);
      if (t) {
        console.info('Textura de roca cargada:', ROCK_TEX_DIR + n);
        return { tex: t, name: n };
      }
    }
    return { tex: null, name: '' };
  };

  const diffuse = await firstOf(ROCK_TEXTURES.diffuse,
    names(['dark_rock_diff', 'dark_rock_diffuse', 'dark_rock_color', 'dark_rock_albedo', 'dark_rock_col']), true);
  const normal = await firstOf(ROCK_TEXTURES.normal,
    names(['dark_rock_nor_gl', 'dark_rock_normal', 'dark_rock_nor_dx', 'dark_rock_nor']), false);
  const rough = await firstOf(ROCK_TEXTURES.rough,
    names(['dark_rock_rough', 'dark_rock_roughness', 'dark_rock_arm']), false);

  if (!diffuse.tex) console.warn('No se encontró la textura difusa de las rocas en', ROCK_TEX_DIR,
    '- escribe el nombre real en ROCK_TEXTURES.diffuse');

  return {
    diffuse: diffuse.tex,
    normal: normal.tex,
    rough: rough.tex,
    roughIsArm: /arm/i.test(rough.name)
  };
}

// Roca de mar puntiaguda: aguja facetada, ancha en la base y afilada en la punta
function makeSpireGeometry(seed) {
  const rnd = mulberry32(seed);
  const geo = new THREE.CylinderGeometry(0.1, 1.0, 1, 9, 8, false);
  const pos = geo.attributes.position;
  const p1 = rnd() * 6.28, p2 = rnd() * 6.28, p3 = rnd() * 6.28;
  const leanX = (rnd() - 0.5) * 0.9;
  const leanZ = (rnd() - 0.5) * 0.9;
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const t = v.y + 0.5;                 // 0 = base, 1 = punta
    const ang = Math.atan2(v.z, v.x);
    // aristas irregulares que suben por la aguja
    const ridge = 1 + 0.32 * Math.sin(3 * ang + p1) + 0.2 * Math.sin(5 * ang + p2) + 0.12 * Math.sin(8 * ang + p3 + t * 4);
    // ruido de facetas por posición (las costuras de la malla comparten el mismo valor)
    const h = Math.sin(v.x * 127.1 + v.y * 311.7 + v.z * 74.7 + seed) * 43758.5453;
    const facet = (h - Math.floor(h)) - 0.5;
    const k = ridge * (1 + facet * 0.22);
    pos.setXYZ(i, v.x * k + leanX * t * t, v.y + facet * 0.04 * (1 - t), v.z * k + leanZ * t * t);
  }
  geo.computeVertexNormals();
  return geo;
}

// Agrega una aguja al escenario y su colisión. Devuelve el radio aproximado de su base en el agua.
function addSpire(x, z, R, V, rnd, mat) {
  const H = V + WATER_Y + 0.6;     // V = altura visible sobre el agua; el resto queda bajo el agua
  const mesh = new THREE.Mesh(makeSpireGeometry(Math.floor(rnd() * 1e6)), mat);
  mesh.scale.set(R, H, R * (0.85 + rnd() * 0.3));
  mesh.position.set(x, -0.6 + H / 2, z);
  mesh.rotation.y = rnd() * Math.PI * 2;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  scene.add(mesh);

  const t = (WATER_Y + 0.6) / H;
  const foot = R * (1 - 0.9 * t) * 1.1;
  rocks.push({ x, z, r: Math.max(foot, 1.2), topY: WATER_Y + V, mesh });
  return foot;
}

// Grupo de rocas: una aguja principal con agujas más pequeñas alrededor
function buildRockCluster(x, z, size, rnd, mat) {
  const C = {
    small:  { R: [2.8, 3.8], V: [2.0, 3.0],   sats: [1, 2] },   // se pueden saltar
    medium: { R: [4.0, 5.5], V: [6.5, 9.5],   sats: [2, 3] },
    large:  { R: [6.0, 8.0], V: [12.0, 17.0], sats: [2, 4] }
  }[size];
  const R = C.R[0] + rnd() * (C.R[1] - C.R[0]);
  const V = C.V[0] + rnd() * (C.V[1] - C.V[0]);
  const mainFoot = addSpire(x, z, R, V, rnd, mat);

  const n = C.sats[0] + Math.floor(rnd() * (C.sats[1] - C.sats[0] + 1));
  const a0 = rnd() * Math.PI * 2;
  for (let i = 0; i < n; i++) {
    const ang = a0 + (i * Math.PI * 2) / n + (rnd() - 0.5) * 0.7;
    const sR = R * (0.45 + rnd() * 0.3);
    const sV = V * (0.35 + rnd() * 0.35);
    const dist = mainFoot * 0.85 + sR * 0.5 + rnd() * 2;
    addSpire(x + Math.cos(ang) * dist, z + Math.sin(ang) * dist, sR, sV, rnd, mat);
  }
}

async function buildRocks() {
  let tx = { diffuse: null, normal: null, rough: null, roughIsArm: false };
  try { tx = await loadRockTextures(); } catch (err) { console.warn('Error cargando texturas de rocas', err); }

  const mat = new THREE.MeshStandardMaterial({
    color: tx.diffuse ? 0xd0d8e0 : 0x3d434b,
    map: tx.diffuse,
    normalMap: tx.normal,
    normalScale: new THREE.Vector2(1.3, 1.3),
    roughness: 0.95,
    metalness: 0.0,
    flatShading: true          // caras angulosas, como roca de mar
  });
  if (tx.rough) {
    mat.roughnessMap = tx.rough;
    mat.roughness = 1.0;
    if (tx.roughIsArm) { mat.metalnessMap = tx.rough; mat.metalness = 1.0; }
  }

  const rnd = mulberry32(20261130);

  // El área de juego se divide en una cuadrícula y se pone un grupo en cada celda (con huecos),
  // así las rocas quedan repartidas por todo el escenario y no solo en el centro.
  const COLS = 6, ROWS = 5;
  const xMin = -72, xMax = 72, zMin = -40, zMax = 56;
  const cw = (xMax - xMin) / COLS;
  const ch = (zMax - zMin) / ROWS;
  const footprint = { small: 3, medium: 6, large: 10 };
  const placed = [];

  for (let ci = 0; ci < COLS; ci++) {
    for (let cj = 0; cj < ROWS; cj++) {
      if (rnd() < 0.28) continue;                         // celda vacía (deja pasillos)
      const roll = rnd();
      const size = roll < 0.4 ? 'small' : roll < 0.8 ? 'medium' : 'large';
      const fp = footprint[size];

      for (let attempt = 0; attempt < 14; attempt++) {
        const x = xMin + (ci + 0.15 + rnd() * 0.7) * cw;
        const z = zMin + (cj + 0.15 + rnd() * 0.7) * ch;
        if (Math.hypot(x, z - 14) < 15 + fp) continue;                      // zona de inicio del Jaeger
        if (placed.some((p) => Math.hypot(p.x - x, p.z - z) < p.fp + fp + 6)) continue;
        buildRockCluster(x, z, size, rnd, mat);
        placed.push({ x, z, fp });
        break;
      }
    }
  }
  console.info(`Rocas colocadas: ${rocks.length} agujas en ${placed.length} grupos`);
}

// Empuja a un personaje fuera de las rocas (si va saltando por encima de la roca, no choca)
function resolveRockCollisions(pos, radius, feetY) {
  for (const rk of rocks) {
    if (feetY > rk.topY - 0.5) continue;
    const dx = pos.x - rk.x;
    const dz = pos.z - rk.z;
    const minD = rk.r + radius;
    const d2 = dx * dx + dz * dz;
    if (d2 >= minD * minD) continue;
    const d = Math.sqrt(d2) || 0.0001;
    const push = minD - d;
    pos.x += (dx / d) * push;
    pos.z += (dz / d) * push;
  }
}

// ==========================================
// 4. ESTADO DEL JUEGO Y KAIJUS
// ==========================================
const JAEGER_WALK_SPEED = 11.0;   // caminar
const JAEGER_RUN_SPEED = 21.0;    // correr (mantener Shift)
const JUMP_VELOCITY = 28.0;       // impulso del salto
const GRAVITY = 55.0;
const JAEGER_DASH_SPEED = 40.0;
const PUNCH_DURATION = 0.38;

const state = {
  cameraMode: 'follow',
  hp: 100,
  heat: 0,
  overheated: false,
  wallHp: 100,
  score: 0,
  wave: 1,
  kaijusDefeated: 0,
  gameOver: false,
  punchTimer: 0,
  punchSide: 1,
  plasmaCooldown: 0,
  blocking: false,
  dashTimer: 0,
  dashCooldown: 0,
  shake: 0,
  walkPhase: 0,
  stepAccum: 0,
  moveVel: new THREE.Vector3(),
  turnVel: 0,
  cockpitYawOffset: 0,
  cockpitPitchOffset: -0.04,
  running: false,
  runBlend: 0,
  airBlend: 0,
  velY: 0,
  grounded: true,
  stepSide: 1,
  started: false,
  paused: false,
  pausedAt: 0,
  lastProgrammaticUnlock: 0,
  punchHitTimer: 0,
  cannonShotTimer: 0
};

const keys = {};
const kaijus = [];
const projectiles = [];
const enemyProjectiles = [];
const particles = [];

function buildFallbackOtachiMesh(colorHex = 0x76ff03) {
  const g = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({ color: 0x1b2b28, roughness: 0.65, metalness: 0.25 });
  const glow = new THREE.MeshStandardMaterial({ color: colorHex, emissive: colorHex, emissiveIntensity: 1.8 });

  const body = new THREE.Mesh(new THREE.CapsuleGeometry(3.2, 8.5, 8, 12), mat);
  body.position.set(0, 7.5, 0);
  body.rotation.x = Math.PI * 0.25;
  g.add(body);

  const head = new THREE.Mesh(new THREE.ConeGeometry(2.3, 5.5, 7), mat);
  head.position.set(0, 11.5, -4.2);
  head.rotation.x = -Math.PI * 0.45;
  g.add(head);

  const eyeL = new THREE.Mesh(new THREE.SphereGeometry(0.45, 8, 8), glow);
  eyeL.position.set(-1.1, 11.8, -5.8);
  const eyeR = eyeL.clone();
  eyeR.position.x = 1.1;
  g.add(eyeL, eyeR);

  const tail = new THREE.Mesh(new THREE.ConeGeometry(1.6, 9, 6), mat);
  tail.position.set(0, 5.2, 5.8);
  tail.rotation.x = Math.PI * 0.65;
  g.add(tail);

  return g;
}

function spawnKaiju() {
  const spec = OTACHI_SPEC;
  const wrapper = new THREE.Group(); // en el origen mientras se construye el rig
  const body = new THREE.Group();    // pivote para animaciones de respaldo
  wrapper.add(body);

  let modelRoot = null;
  let kRig = null;

  if (otachiTemplate) {
    // SkeletonUtils.clone reasigna correctamente el esqueleto en el clon
    modelRoot = SkeletonUtils.clone(otachiTemplate);
    modelRoot.traverse((child) => {
      if (child.isMesh) {
        child.castShadow = true;
        child.receiveShadow = true;
        child.frustumCulled = false;
        // Material propio por kaiju (el destello de daño no afecta a otros)
        if (Array.isArray(child.material)) {
          child.material = child.material.map((m) => m.clone());
        } else if (child.material) {
          child.material = child.material.clone();
        }
      }
    });
    body.add(modelRoot);
    kRig = buildKaijuBoneRig(wrapper, modelRoot);
  } else {
    modelRoot = buildFallbackOtachiMesh(spec.accentColor);
    body.add(modelRoot);
  }

  // Ahora sí lo colocamos en el mundo
  const angle = (Math.random() - 0.5) * 1.3;
  const radius = 50 + Math.random() * 10;
  wrapper.position.set(Math.sin(angle) * radius, 0, -Math.cos(angle) * radius);

  // --- UI: BARRA DE VIDA ---
  const uiGroup = new THREE.Group();

  const barBg = new THREE.Mesh(
    new THREE.PlaneGeometry(8.0, 0.8),
    new THREE.MeshBasicMaterial({ color: 0x334155, side: THREE.DoubleSide, depthTest: false })
  );
  barBg.renderOrder = 1;

  const fillGeo = new THREE.PlaneGeometry(7.6, 0.5);
  fillGeo.translate(3.8, 0, 0); // pivote a la izquierda
  const barFill = new THREE.Mesh(
    fillGeo,
    new THREE.MeshBasicMaterial({ color: spec.accentColor, side: THREE.DoubleSide, depthTest: false })
  );
  barFill.position.set(-3.8, 0, 0.05);
  barFill.renderOrder = 2;

  uiGroup.add(barBg);
  uiGroup.add(barFill);
  scene.add(uiGroup);
  scene.add(wrapper);

  const kaiju = {
    spec,
    wrapper,
    body,
    modelRoot,
    kRig,
    uiGroup,
    barFill,
    hp: spec.hp + (state.wave - 1) * 25,
    maxHp: spec.hp + (state.wave - 1) * 25,
    attackTimer: 1.2 + Math.random() * 1.4,
    prevX: wrapper.position.x,
    prevZ: wrapper.position.z,
    stuckTimer: 0,
    avoidSide: 0,
    avoidTimer: 0,
    voiceTimer: 5 + Math.random() * 3,
    stepIdx: 0,
    walkCycle: Math.random() * Math.PI * 2,
    animState: 'walk',
    animTimer: 0,
    hitGlow: 0,
    hasDealtDamage: false,
    materials: []
  };

  modelRoot.traverse((child) => {
    if (child.isMesh && child.material) {
      if (Array.isArray(child.material)) kaiju.materials.push(...child.material);
      else kaiju.materials.push(child.material);
    }
  });

  kaijus.push(kaiju);

  kaiju.stepIdx = Math.floor((kaiju.walkCycle - Math.PI / 2) / Math.PI);
  sfx.playKaijuVoice(new THREE.Vector3(wrapper.position.x, 9, wrapper.position.z));
  showBanner('¡OTACHI HA APARECIDO!');
}

function spawnParticles(origin, colorHex, count = 14, speed = 18) {
  for (let i = 0; i < count; i++) {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.55, 0.55, 0.55),
      new THREE.MeshBasicMaterial({ color: colorHex })
    );
    mesh.position.copy(origin);
    const vel = new THREE.Vector3(
      (Math.random() - 0.5) * speed,
      Math.random() * speed * 0.75 + 2,
      (Math.random() - 0.5) * speed
    );
    scene.add(mesh);
    particles.push({ mesh, vel, life: 0.45 + Math.random() * 0.35 });
  }
}

function showBanner(text, duration = 2200) {
  const banner = document.getElementById('center-banner');
  banner.textContent = text;
  banner.classList.remove('hidden');
  clearTimeout(showBanner._t);
  showBanner._t = setTimeout(() => banner.classList.add('hidden'), duration);
}

// ==========================================
// 4B. EFECTOS VISUALES (cañón de plasma, escupitajo e impactos)
// ==========================================
function makeGlowTexture(stops) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  stops.forEach(([o, col]) => grad.addColorStop(o, col));
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

const FX_TEX = {
  cyan: makeGlowTexture([[0, 'rgba(255,255,255,1)'], [0.18, 'rgba(190,250,255,1)'], [0.45, 'rgba(64,196,255,0.55)'], [1, 'rgba(0,80,255,0)']]),
  green: makeGlowTexture([[0, 'rgba(250,255,230,1)'], [0.18, 'rgba(190,255,120,1)'], [0.45, 'rgba(118,255,3,0.55)'], [1, 'rgba(20,120,0,0)']]),
  ringCyan: makeGlowTexture([[0, 'rgba(0,0,0,0)'], [0.62, 'rgba(0,0,0,0)'], [0.82, 'rgba(120,235,255,0.95)'], [0.93, 'rgba(64,196,255,0.35)'], [1, 'rgba(0,0,0,0)']]),
  ringGreen: makeGlowTexture([[0, 'rgba(0,0,0,0)'], [0.62, 'rgba(0,0,0,0)'], [0.82, 'rgba(190,255,110,0.95)'], [0.93, 'rgba(118,255,3,0.35)'], [1, 'rgba(0,0,0,0)']])
};
const FX_COLOR = { cyan: 0x40c4ff, green: 0x76ff03 };
const FX_SPARK = { cyan: 0x9af0ff, green: 0xc6ff5a };

const vfx = [];

function spawnGlow(pos, tex, size, life, grow = 0, opacity = 1, shrink = false) {
  const mat = new THREE.SpriteMaterial({
    map: tex,
    blending: THREE.AdditiveBlending,
    transparent: true,
    depthWrite: false,
    opacity
  });
  const sp = new THREE.Sprite(mat);
  sp.position.copy(pos);
  sp.scale.setScalar(size);
  scene.add(sp);
  vfx.push({ sp, life, maxLife: life, size, grow, opacity, shrink });
}

function updateVfx(dt) {
  for (let i = vfx.length - 1; i >= 0; i--) {
    const f = vfx[i];
    f.life -= dt;
    if (f.life <= 0) {
      scene.remove(f.sp);
      f.sp.material.dispose();
      vfx.splice(i, 1);
      continue;
    }
    const t = 1 - f.life / f.maxLife;
    f.sp.scale.setScalar(f.size * (1 + f.grow * t) * (f.shrink ? 1 - t * 0.85 : 1));
    f.sp.material.opacity = f.opacity * Math.pow(1 - t, 1.4);
  }
}

// Proyectil de energía: núcleo brillante, halo, cola alargada y estela
function createEnergyBolt(kind, dirVec, scale = 1) {
  const g = new THREE.Group();
  const tex = FX_TEX[kind];
  const mk = (opacity) => new THREE.SpriteMaterial({
    map: tex, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, opacity
  });
  const halo = new THREE.Sprite(mk(0.6));
  halo.scale.setScalar(12);
  const core = new THREE.Sprite(mk(1));
  core.scale.setScalar(5.2);

  const up = new THREE.Vector3(0, 1, 0);
  const back = dirVec.clone().negate();

  const tailGeo = new THREE.ConeGeometry(1.7, 16, 14, 1, true);
  tailGeo.translate(0, 8, 0);
  const tail = new THREE.Mesh(tailGeo, new THREE.MeshBasicMaterial({
    color: FX_COLOR[kind], transparent: true, opacity: 0.45,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
  }));
  tail.quaternion.setFromUnitVectors(up, back);

  const innerGeo = new THREE.ConeGeometry(0.8, 11, 10, 1, true);
  innerGeo.translate(0, 5.5, 0);
  const inner = new THREE.Mesh(innerGeo, new THREE.MeshBasicMaterial({
    color: 0xeaffff, transparent: true, opacity: 0.85,
    blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
  }));
  inner.quaternion.setFromUnitVectors(up, back);

  g.add(tail, inner, halo, core);
  g.scale.setScalar(scale);
  g.userData = { halo, core };
  return g;
}

function disposeBolt(g) {
  g.traverse((o) => {
    if (o.material) o.material.dispose();
    if (o.geometry) o.geometry.dispose();
  });
}

// Estela de destellos que se va apagando detrás del proyectil
function emitBoltTrail(p, dt, kind, size) {
  p.trailAcc = (p.trailAcc || 0) + dt;
  while (p.trailAcc >= 0.025) {
    p.trailAcc -= 0.025;
    const pos = p.mesh.position.clone();
    pos.x += (Math.random() - 0.5) * 0.5;
    pos.y += (Math.random() - 0.5) * 0.5;
    pos.z += (Math.random() - 0.5) * 0.5;
    spawnGlow(pos, FX_TEX[kind], size, 0.4, -0.2, 0.7, true);
  }
}

function pulseBolt(p, kind) {
  p.age = (p.age || 0) + 1 / 60;
  const ud = p.mesh.userData;
  if (!ud.halo) return;
  ud.halo.scale.setScalar(12 * (1 + 0.14 * Math.sin(p.age * 45)));
  ud.core.scale.setScalar(5.2 * (1 + 0.08 * Math.sin(p.age * 70 + 1)));
}

function muzzleFlash(pos, dir, kind) {
  const ring = kind === 'cyan' ? FX_TEX.ringCyan : FX_TEX.ringGreen;
  spawnGlow(pos, FX_TEX[kind], 12, 0.22, 0.6);
  spawnGlow(pos, ring, 5, 0.38, 5.5, 0.95);
  for (let i = 0; i < 6; i++) {
    const p = pos.clone().addScaledVector(dir, 1.2 + i * 1.5);
    spawnGlow(p, FX_TEX[kind], 3.4 - i * 0.4, 0.16 + i * 0.02, 0.2, 0.85, true);
  }
  spawnParticles(pos, FX_SPARK[kind], 8, 16);
}

function impactFx(pos, kind, big = 1) {
  const ring = kind === 'cyan' ? FX_TEX.ringCyan : FX_TEX.ringGreen;
  spawnGlow(pos, FX_TEX[kind], 16 * big, 0.32, 0.9);
  spawnGlow(pos, ring, 4 * big, 0.45, 6, 1);
  spawnGlow(pos, ring, 2 * big, 0.65, 9, 0.6);
  spawnParticles(pos, FX_SPARK[kind], Math.round(14 * big), 22 * big);
}

// ==========================================
// 5. ACCIONES DE COMBATE
// ==========================================
// El golpe suena de inmediato (en la muestra el impacto llega ~0.23 s después de empezar)
// y el daño, el destello y el empuje se aplican justo en ese instante.
const PUNCH_IMPACT_TIME = 0.23;

function triggerPunch() {
  if (state.gameOver || state.punchTimer > 0) return;
  state.punchTimer = PUNCH_DURATION;
  state.punchSide *= -1;
  state.punchHitTimer = PUNCH_IMPACT_TIME;
  sfx.playPunch();
}

function performPunchHit() {
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(jaegerRoot.quaternion).normalize();
  const sideOffset = new THREE.Vector3(state.punchSide * 3.0, 10.8, 0).applyQuaternion(jaegerRoot.quaternion);
  const hitCenter = jaegerRoot.position.clone().add(sideOffset).addScaledVector(forward, 8.0);

  punchFlash.position.copy(hitCenter).sub(jaegerRoot.position);
  punchFlash.material.opacity = 0.9;
  spawnParticles(hitCenter, 0xffab40, 12, 18);
  state.shake = Math.max(state.shake, 0.14);

  jaegerRoot.position.addScaledVector(forward, 0.95);

  for (let i = kaijus.length - 1; i >= 0; i--) {
    const k = kaijus[i];
    if (k.wrapper.position.distanceTo(jaegerRoot.position) < 22.0) {
      damageKaiju(i, 45, forward.clone().multiplyScalar(14));
    }
  }
}

// El audio del cañón trae ~5.5 s de zumbido de carga y el "bom" aparece en 5.47-5.65 s.
// Se salta el zumbido y el disparo (proyectil + fogonazo) sale 0.16 s después de empezar el sonido,
// justo cuando entra el estallido.
const CANNON_BOOM_DELAY = 0.16;

function triggerPlasma() {
  if (state.gameOver || state.overheated || state.plasmaCooldown > 0) return;
  state.plasmaCooldown = 0.42;
  state.heat = Math.min(100, state.heat + 22);
  if (state.heat >= 100) {
    state.overheated = true;
    showBanner('¡CAÑÓN SOBRECALENTADO! PULSA [Q] PARA VENTILAR');
  }
  sfx.playCannon();
  state.cannonShotTimer = CANNON_BOOM_DELAY;
}

function fireCannonShot() {
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(jaegerRoot.quaternion).normalize();
  const startPos = jaegerRoot.position.clone().add(new THREE.Vector3(0, 11.2, 0)).addScaledVector(forward, 4.5);

  const dirN = forward.clone();
  const bolt = createEnergyBolt('cyan', dirN, 1);
  bolt.position.copy(startPos);
  scene.add(bolt);
  projectiles.push({ mesh: bolt, vel: forward.multiplyScalar(82), life: 1.4, trailAcc: 0, age: 0 });

  muzzleFlash(startPos, dirN, 'cyan');
  state.shake = Math.max(state.shake, 0.2);
}

function triggerJump() {
  if (state.gameOver || !state.grounded) return;
  state.velY = JUMP_VELOCITY;
  state.grounded = false;
  sfx.playVent();
  const p = jaegerRoot.position.clone();
  p.y = WATER_Y + 0.3;
  spawnParticles(p, 0xcdeeff, 12, 12);
}

function triggerDash() {
  if (state.gameOver || state.dashCooldown > 0 || state.dashTimer > 0) return;
  state.dashTimer = 0.24;
  state.dashCooldown = 1.05;
  sfx.playVent();
  spawnParticles(jaegerRoot.position.clone().add(new THREE.Vector3(0, 6, 0)), 0x80d8ff, 10, 14);
}

function triggerVentHeat() {
  if (state.heat <= 0) return;
  state.heat = Math.max(0, state.heat - 45);
  if (state.heat < 25) state.overheated = false;
  sfx.playVent();
  showBanner('VENTILACIÓN TÉRMICA ACTIVADA');
}

function damageKaiju(index, amount, knockback = null) {
  const k = kaijus[index];
  if (!k) return;
  k.hp -= amount;

  if (k.animState !== 'hit') {
    k.animState = 'hit';
    k.animTimer = 0.4;
    k.hitGlow = 0.6;
    k.hasDealtDamage = false;
  }

  spawnParticles(k.wrapper.position.clone().add(new THREE.Vector3(0, 8, 0)), k.spec.accentColor, 10, 16);
  if (knockback) {
    const kb = knockback.clone();
    kb.y = 0;
    k.wrapper.position.addScaledVector(kb, 0.25);
  }

  const ratio = Math.max(0, k.hp / k.maxHp);
  k.barFill.scale.x = Math.max(0.001, ratio);

  if (k.hp <= 0) {
    sfx.playExplosion();
    state.shake = 0.65;
    state.score += k.spec.score;
    state.kaijusDefeated++;
    spawnParticles(k.wrapper.position.clone().add(new THREE.Vector3(0, 8, 0)), 0xff5252, 28, 26);
    scene.remove(k.wrapper);
    scene.remove(k.uiGroup);
    kaijus.splice(index, 1);

    if (state.kaijusDefeated % 3 === 0) {
      state.wave++;
      showBanner(`OLEADA ${state.wave} — OTACHI MÁS FUERTE`);
    } else {
      showBanner('OBJETIVO NEUTRALIZADO. PREPARANDO SIGUIENTE...');
    }

    setTimeout(() => {
      if (!state.gameOver && kaijus.length === 0) spawnKaiju();
    }, 2500);
  }
}

function damageJaeger(amount, kind = 'melee') {
  if (state.dashTimer > 0) return;
  const actual = state.blocking ? amount * 0.25 : amount;
  state.hp = Math.max(0, state.hp - actual);
  state.shake = Math.max(state.shake, state.blocking ? 0.18 : 0.45);
  if (state.blocking) sfx.playBlock();
  else sfx.playKaijuHit(kind === 'spit' ? 0.7 : 1);

  if (state.hp <= 0 && !state.gameOver) {
    endGame('JAEGER FUERA DE COMBATE', `El Gipsy Danger sufrió daños críticos. Puntuación: ${state.score}`);
  }
}

function clearKaijusAndProjectiles() {
  kaijus.forEach((k) => {
    scene.remove(k.wrapper);
    scene.remove(k.uiGroup);
  });
  kaijus.length = 0;
  enemyProjectiles.forEach((p) => scene.remove(p.mesh));
  enemyProjectiles.length = 0;
}

function startKaijuMode() {
  clearKaijusAndProjectiles();
  state.wallHp = 100;
  state.wave = 1;
  state.kaijusDefeated = 0;

  const wallPanel = document.getElementById('wall-panel');
  if (wallPanel) wallPanel.style.display = 'block';
  document.getElementById('stat1-label').textContent = 'OLEADA';
  document.getElementById('stat2-label').textContent = 'OTACHI';

  showBanner('ALERTA OTACHI — ¡DEFENSA ACTIVA!');
  spawnKaiju();
}

// ---- Cámara de seguimiento (tercera persona automática) ----
const FOLLOW_HEIGHT = 17;      // altura de la cámara sobre el Jaeger
const FOLLOW_DIST = 36;        // distancia detrás del Jaeger
const FOLLOW_LOOK_AHEAD = 14;  // hacia dónde mira (delante del Jaeger)
const _followUp = new THREE.Vector3(0, 1, 0);
const followLook = new THREE.Vector3();

function getFollowTargets() {
  const yaw = jaegerRoot.rotation.y;
  const desiredPos = new THREE.Vector3(0, FOLLOW_HEIGHT, FOLLOW_DIST)
    .applyAxisAngle(_followUp, yaw)
    .add(jaegerRoot.position);
  const desiredLook = new THREE.Vector3(0, 10, -FOLLOW_LOOK_AHEAD)
    .applyAxisAngle(_followUp, yaw)
    .add(jaegerRoot.position);
  return { desiredPos, desiredLook };
}

const CAMERA_LABELS = {
  follow: '[C] CÁMARA: SEGUIMIENTO',
  cockpit: '[C] CÁMARA: CABINA',
  orbit: '[C] CÁMARA: ORBITAL'
};

function cycleCameraMode() {
  const order = ['follow', 'cockpit', 'orbit'];
  const next = order[(order.indexOf(state.cameraMode) + 1) % order.length];
  setCameraMode(next);
}

function setCameraMode(mode) {
  state.cameraMode = mode;
  const visor = document.getElementById('cockpit-visor');
  const btn = document.getElementById('btn-camera');
  btn.textContent = CAMERA_LABELS[mode];

  if (mode === 'cockpit') {
    controls.enabled = false;
    visor.classList.remove('hidden');
    setCockpitHeadHidden(true);
    state.cockpitYawOffset = 0;
    state.cockpitPitchOffset = -0.04;
    camera.rotation.set(state.cockpitPitchOffset, jaegerRoot.rotation.y, 0);
    try { pointerControls.lock(); } catch (_) {}
    return;
  }

  if (pointerControls.isLocked) { state.lastProgrammaticUnlock = performance.now(); pointerControls.unlock(); }
  visor.classList.add('hidden');
  setCockpitHeadHidden(false);

  if (mode === 'follow') {
    controls.enabled = false;
    const { desiredPos, desiredLook } = getFollowTargets();
    camera.position.copy(desiredPos);
    followLook.copy(desiredLook);
    camera.lookAt(followLook);
  } else {
    controls.enabled = true;
    camera.position.set(
      jaegerRoot.position.x + 12,
      jaegerRoot.position.y + 16,
      jaegerRoot.position.z + 28
    );
    controls.target.set(jaegerRoot.position.x, jaegerRoot.position.y + 10, jaegerRoot.position.z);
  }
}

function endGame(title, desc) {
  state.gameOver = true;
  if (pointerControls.isLocked) { state.lastProgrammaticUnlock = performance.now(); pointerControls.unlock(); }
  setCockpitHeadHidden(false);
  document.getElementById('overlay-title').textContent = title;
  document.getElementById('overlay-desc').textContent = desc;
  document.getElementById('overlay-screen').classList.remove('hidden');
}

function resetGame() {
  state.hp = 100;
  state.heat = 0;
  state.overheated = false;
  state.wallHp = 100;
  state.score = 0;
  state.kaijusDefeated = 0;
  state.gameOver = false;
  state.moveVel.set(0, 0, 0);
  state.turnVel = 0;
  state.cockpitYawOffset = 0;
  state.cockpitPitchOffset = -0.04;
  jaegerRoot.position.set(0, 0, 14);
  jaegerRoot.rotation.set(0, 0, 0);
  state.velY = 0;
  state.grounded = true;
  state.punchHitTimer = 0;
  state.cannonShotTimer = 0;
  document.getElementById('overlay-screen').classList.add('hidden');
  startKaijuMode();
}

// ==========================================
// 5B. MENÚ DE INICIO Y PAUSA
// ==========================================
const startMenu = document.getElementById('start-menu');
const pauseMenu = document.getElementById('pause-menu');
const btnStart = document.getElementById('btn-start');
const hudEl = document.getElementById('hud');

function clearHeldKeys() {
  for (const k in keys) keys[k] = false;
  state.blocking = false;
}

function startGame() {
  startMenu.classList.add('menu-hidden');
  pauseMenu.classList.add('menu-hidden');
  hudEl.style.display = '';
  state.started = true;
  state.paused = false;
  clearHeldKeys();
  sfx.init();              // el audio solo puede iniciar después de un clic del usuario
  sfx.startAmbient();
  resetGame();             // reinicia vida, calor, posición y lanza al Otachi
  setCameraMode('follow');
}

function pauseGame() {
  if (!state.started || state.paused || state.gameOver) return;
  state.paused = true;
  state.pausedAt = performance.now();
  clearHeldKeys();
  if (pointerControls.isLocked) { state.lastProgrammaticUnlock = performance.now(); pointerControls.unlock(); }
  if (sfx.ctx) sfx.ctx.suspend();
  pauseMenu.classList.remove('menu-hidden');
}

function resumeGame() {
  if (!state.paused) return;
  state.paused = false;
  pauseMenu.classList.add('menu-hidden');
  if (sfx.ctx) sfx.ctx.resume();
  if (state.cameraMode === 'cockpit') {
    try { pointerControls.lock(); } catch (_) {}
  }
}

function goToMainMenu() {
  state.paused = false;
  state.started = false;
  clearHeldKeys();
  pauseMenu.classList.add('menu-hidden');
  document.getElementById('overlay-screen').classList.add('hidden');
  clearKaijusAndProjectiles();
  state.gameOver = false;
  if (state.cameraMode === 'cockpit') setCameraMode('follow');
  hudEl.style.display = 'none';
  startMenu.classList.remove('menu-hidden');
  if (sfx.ctx) sfx.ctx.resume();
}

btnStart.addEventListener('click', () => { btnStart.blur(); startGame(); });
document.getElementById('btn-resume').addEventListener('click', (e) => { e.currentTarget.blur(); resumeGame(); });
document.getElementById('btn-pause-restart').addEventListener('click', (e) => {
  e.currentTarget.blur();
  state.paused = false;
  pauseMenu.classList.add('menu-hidden');
  if (sfx.ctx) sfx.ctx.resume();
  resetGame();
  setCameraMode(state.cameraMode);
});
document.getElementById('btn-pause-menu').addEventListener('click', (e) => { e.currentTarget.blur(); goToMainMenu(); });

// En modo cabina, Esc libera el ratón: eso también activa la pausa
pointerControls.addEventListener('unlock', () => {
  if (performance.now() - state.lastProgrammaticUnlock < 400) return;
  if (state.cameraMode === 'cockpit' && state.started && !state.paused && !state.gameOver) pauseGame();
});

// ==========================================
// 6. EVENTOS DE TECLADO, RATÓN Y UI
// ==========================================
window.addEventListener('keydown', (e) => {
  if (e.code === 'Escape') {
    e.preventDefault();
    if (state.started && !state.gameOver) {
      if (!state.paused) pauseGame();
      else if (performance.now() - state.pausedAt > 250) resumeGame();
    }
    return;
  }
  if (!state.started || state.paused) return;
  keys[e.code] = true;
  if (e.code === 'Space') { e.preventDefault(); triggerJump(); }
  if (e.code === 'KeyE') triggerPunch();
  if (e.code === 'KeyX') triggerDash();
  if (e.code === 'KeyF') triggerPlasma();
  if (e.code === 'KeyQ') triggerVentHeat();
  if (e.code === 'KeyC') cycleCameraMode();
  if (e.code === 'KeyM') {
    sfx.toggleMute();
    document.getElementById('btn-audio').textContent = sfx.muted ? '[M] AUDIO: OFF' : '[M] AUDIO: ON';
  }
  if (e.code === 'KeyH') document.getElementById('file-loader').click();
});

window.addEventListener('keyup', (e) => { keys[e.code] = false; });

window.addEventListener('mousemove', (e) => {
  if (state.cameraMode !== 'cockpit' || state.gameOver || !state.started || state.paused) return;
  if (pointerControls.isLocked) {
    state.cockpitYawOffset = THREE.MathUtils.clamp(
      state.cockpitYawOffset - e.movementX * 0.0022,
      -1.15,
      1.15
    );
    state.cockpitPitchOffset = THREE.MathUtils.clamp(
      state.cockpitPitchOffset - e.movementY * 0.0022,
      -0.85,
      0.85
    );
  }
});

renderer.domElement.addEventListener('mousedown', (e) => {
  if (state.gameOver || !state.started || state.paused) return;
  if (e.button === 0) triggerPunch();
  if (e.button === 2) triggerPlasma();
  if (state.cameraMode === 'cockpit' && !pointerControls.isLocked) {
    try { pointerControls.lock(); } catch (_) {}
  }
});

// El clic derecho dispara el cañón: solo se evita que salga el menú del navegador
renderer.domElement.addEventListener('contextmenu', (e) => e.preventDefault());

// Se elimina el botón del modo entrenamiento si existe en el HTML
const btnArena = document.getElementById('btn-mode-arena');
if (btnArena) btnArena.remove();
const btnKaiju = document.getElementById('btn-mode-kaiju');
if (btnKaiju) btnKaiju.classList.add('active');

document.getElementById('btn-camera').addEventListener('click', () => cycleCameraMode());
document.getElementById('btn-audio').addEventListener('click', () => {
  sfx.toggleMute();
  document.getElementById('btn-audio').textContent = sfx.muted ? '[M] AUDIO: OFF' : '[M] AUDIO: ON';
});
document.getElementById('btn-restart').addEventListener('click', resetGame);

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

// ==========================================
// 7. ANIMACIÓN DE COMBATE REAL Y BUCLE PRINCIPAL
// ==========================================
function computePunchPose(progress, side) {
  let torsoYaw = 0;
  let torsoPitch = 0;
  let activeArmPitch = 0;
  let activeArmYaw = 0;
  let activeForePitch = 0;
  let guardArmPitch = 0.25;
  let guardArmYaw = side * 0.25;
  let guardForePitch = 0.45;
  let hipShift = 0;

  if (progress < 0.28) {
    const t = progress / 0.28;
    const ease = t * t * (3 - 2 * t);
    torsoYaw = -side * 0.26 * ease;
    torsoPitch = 0.04 * ease;
    activeArmPitch = -0.35 * ease;
    activeArmYaw = -side * 0.35 * ease;
    activeForePitch = 0.65 * ease;
    guardArmPitch = 0.45 * ease;
    hipShift = -side * 0.08 * ease;
  } else if (progress < 0.64) {
    const t = (progress - 0.28) / 0.36;
    const easeOut = 1 - Math.pow(1 - t, 3);
    torsoYaw = (-side * 0.26) * (1 - easeOut) + (side * 0.36) * easeOut;
    torsoPitch = 0.14 * easeOut;
    activeArmPitch = (-0.35) * (1 - easeOut) + 1.18 * easeOut;
    activeArmYaw = (-side * 0.35) * (1 - easeOut) + (-side * 0.12) * easeOut;
    activeForePitch = 0.65 * (1 - easeOut) + 0.12 * easeOut;
    guardArmPitch = 0.45;
    hipShift = side * 0.12 * easeOut;
  } else {
    const t = (progress - 0.64) / 0.36;
    const ease = t * t * (3 - 2 * t);
    torsoYaw = (side * 0.36) * (1 - ease);
    torsoPitch = 0.14 * (1 - ease);
    activeArmPitch = 1.18 * (1 - ease);
    activeArmYaw = (-side * 0.12) * (1 - ease);
    activeForePitch = 0.12 * (1 - ease);
    guardArmPitch = 0.45 * (1 - ease);
    hipShift = (side * 0.12) * (1 - ease);
  }

  return {
    torsoYaw,
    torsoPitch,
    activeArmPitch,
    activeArmYaw,
    activeForePitch,
    guardArmPitch,
    guardArmYaw,
    guardForePitch,
    hipShift
  };
}

function animateJaeger(dt, moving, speedRatio) {
  if (state.punchTimer > 0) state.punchTimer = Math.max(0, state.punchTimer - dt);
  if (state.plasmaCooldown > 0) state.plasmaCooldown = Math.max(0, state.plasmaCooldown - dt);
  if (state.dashTimer > 0) state.dashTimer = Math.max(0, state.dashTimer - dt);
  if (state.dashCooldown > 0) state.dashCooldown = Math.max(0, state.dashCooldown - dt);

  // acciones que esperan su momento de sonido: impacto del golpe y estallido del cañón
  if (state.punchHitTimer > 0) {
    state.punchHitTimer -= dt;
    if (state.punchHitTimer <= 0) performPunchHit();
  }
  if (state.cannonShotTimer > 0) {
    state.cannonShotTimer -= dt;
    if (state.cannonShotTimer <= 0) fireCannonShot();
  }

  punchFlash.material.opacity = Math.max(0, punchFlash.material.opacity - dt * 4.5);
  blockShield.material.opacity = state.blocking ? 0.35 : Math.max(0, blockShield.material.opacity - dt * 3.5);

  const grounded = state.grounded;

  const activeMove = grounded && (moving || speedRatio > 0.08);
  state.runBlend += ((state.running && activeMove ? 1 : 0) - state.runBlend) * Math.min(1, dt * 8);
  state.airBlend += ((grounded ? 0 : 1) - state.airBlend) * Math.min(1, dt * 10);
  const rb = state.runBlend;   // 0 = caminar, 1 = correr
  const ab = state.airBlend;   // 0 = en el suelo, 1 = en el aire
  const ratio = Math.min(speedRatio, 2.0);

  if (activeMove) {
    // Un paso cada vez que la fase de la caminata cruza el punto en que el pie toca el suelo
    const prevStep = Math.floor((state.walkPhase - Math.PI / 2) / Math.PI);
    state.walkPhase += dt * (2.3 + ratio * 3.4);
    const curStep = Math.floor((state.walkPhase - Math.PI / 2) / Math.PI);
    if (curStep !== prevStep) {
      sfx.playJaegerStep(state.running);
      state.shake = Math.max(state.shake, 0.12 + 0.1 * rb);
      // salpicadura de agua en el pie que pisa
      state.stepSide = curStep % 2 === 0 ? 1 : -1;
      const rightV = new THREE.Vector3(1, 0, 0).applyQuaternion(jaegerRoot.quaternion);
      const foot = jaegerRoot.position.clone().addScaledVector(rightV, state.stepSide * 1.8);
      foot.y = WATER_Y + 0.3;
      spawnParticles(foot, 0xcdeeff, rb > 0.5 ? 8 : 5, 9);
    }
  } else if (grounded) {
    state.walkPhase += dt * 1.1;
  }

  const stride = activeMove ? Math.sin(state.walkPhase) * (0.38 + 0.34 * rb) : 0;
  const kneeBend = activeMove ? Math.max(0, -Math.cos(state.walkPhase)) * (0.36 + 0.5 * rb) : 0.05;
  const heavyBob = activeMove
    ? Math.abs(Math.sin(state.walkPhase)) * (0.26 + 0.22 * rb)
    : (grounded ? Math.sin(state.walkPhase) * 0.06 : 0);
  const torsoRoll = activeMove ? Math.sin(state.walkPhase) * 0.05 : Math.sin(state.walkPhase) * 0.015;
  let torsoPitch = activeMove ? 0.07 + 0.16 * rb : 0.02;
  let torsoYaw = activeMove ? -Math.sin(state.walkPhase) * (0.06 + 0.05 * rb) : 0;

  if (loadedModel && loadedModel.userData.baseY !== undefined) {
    loadedModel.position.y = loadedModel.userData.baseY + heavyBob;
  }

  const punchActive = state.punchTimer > 0;
  const punchProgress = punchActive ? 1 - state.punchTimer / PUNCH_DURATION : 0;
  const punchPose = punchActive ? computePunchPose(punchProgress, state.punchSide) : null;

  if (punchPose) {
    torsoYaw += punchPose.torsoYaw;
    torsoPitch += punchPose.torsoPitch;
  }

  // Piernas: caminar / correr -> pose de salto (rodillas dobladas)
  const lThigh = stride * (1 - ab) + 0.25 * ab;
  const rThigh = -stride * (1 - ab) + 0.15 * ab;
  const lCalf = kneeBend * (1 - ab) + 0.8 * ab;
  const rCalf = kneeBend * 0.85 * (1 - ab) + 0.65 * ab;

  // Brazos: balanceo al caminar, más fuertes y flexionados al correr, arriba al saltar
  let lArmPitch = -stride * (0.45 + 0.5 * rb);
  let lArmYaw = 0;
  let lForePitch = 0.8 * rb;

  let rArmPitch = stride * (0.45 + 0.5 * rb);
  let rArmYaw = 0;
  let rForePitch = 0.8 * rb;

  if (ab > 0.01) {
    lArmPitch = lArmPitch * (1 - ab) + 0.8 * ab;
    rArmPitch = rArmPitch * (1 - ab) + 0.8 * ab;
    lForePitch = lForePitch * (1 - ab) + 0.5 * ab;
    rForePitch = rForePitch * (1 - ab) + 0.5 * ab;
  }

  if (state.blocking) {
    lArmPitch = 0.62;
    lArmYaw = 0.25;
    lForePitch = 0.7;
    rArmPitch = 0.62;
    rArmYaw = -0.25;
    rForePitch = 0.7;
  }

  if (punchPose) {
    if (state.punchSide < 0) {
      lArmPitch = punchPose.activeArmPitch;
      lArmYaw = punchPose.activeArmYaw;
      lForePitch = punchPose.activeForePitch;
      rArmPitch = punchPose.guardArmPitch;
      rArmYaw = punchPose.guardArmYaw;
      rForePitch = punchPose.guardForePitch;
    } else {
      rArmPitch = punchPose.activeArmPitch;
      rArmYaw = punchPose.activeArmYaw;
      rForePitch = punchPose.activeForePitch;
      lArmPitch = punchPose.guardArmPitch;
      lArmYaw = punchPose.guardArmYaw;
      lForePitch = punchPose.guardForePitch;
    }
  }

  if (boneRig) {
    const blend = Math.min(1, dt * 13);
    const stanceSpread = punchPose ? punchPose.hipShift : 0;

    if (boneRig.leftThigh) rotateBoneSafe(boneRig.leftThigh, lThigh - (punchPose ? 0.12 : 0), 0, stanceSpread, blend);
    if (boneRig.rightThigh) rotateBoneSafe(boneRig.rightThigh, rThigh - (punchPose ? 0.12 : 0), 0, -stanceSpread, blend);
    if (boneRig.leftCalf) rotateBoneSafe(boneRig.leftCalf, lCalf + (punchPose ? 0.18 : 0), 0, 0, blend);
    if (boneRig.rightCalf) rotateBoneSafe(boneRig.rightCalf, rCalf + (punchPose ? 0.18 : 0), 0, 0, blend);

    if (boneRig.hips) {
      rotateBoneSafe(boneRig.hips, torsoPitch * 0.5, torsoYaw * 0.55, -torsoRoll * 0.6, blend);
    }
    boneRig.spines.forEach((sp, idx) => {
      const w = (idx + 1) / boneRig.spines.length;
      rotateBoneSafe(sp, torsoPitch * w, torsoYaw * w, torsoRoll * w, blend);
    });
    if (boneRig.head) {
      rotateBoneSafe(boneRig.head, -torsoPitch * 0.45, -torsoYaw * 0.35, -torsoRoll * 0.5, blend);
    }

    if (boneRig.leftArm) rotateBoneSafe(boneRig.leftArm, lArmPitch, lArmYaw, state.blocking ? -0.14 : 0, blend);
    if (boneRig.rightArm) rotateBoneSafe(boneRig.rightArm, rArmPitch, rArmYaw, state.blocking ? 0.14 : 0, blend);
    if (boneRig.leftForeArm) rotateBoneSafe(boneRig.leftForeArm, lForePitch, 0, 0, blend);
    if (boneRig.rightForeArm) rotateBoneSafe(boneRig.rightForeArm, rForePitch, 0, 0, blend);
  } else if (fallbackRig) {
    fallbackRig.leftLegPivot.rotation.x = lThigh;
    fallbackRig.rightLegPivot.rotation.x = rThigh;
    fallbackRig.torso.rotation.x = torsoPitch;
    fallbackRig.torso.rotation.y = torsoYaw;
    fallbackRig.torso.rotation.z = torsoRoll;

    if (punchPose) {
      if (state.punchSide < 0) {
        fallbackRig.leftArmPivot.rotation.x = punchPose.activeArmPitch;
        fallbackRig.leftArmPivot.rotation.y = punchPose.activeArmYaw;
        fallbackRig.rightArmPivot.rotation.x = punchPose.guardArmPitch;
      } else {
        fallbackRig.rightArmPivot.rotation.x = punchPose.activeArmPitch;
        fallbackRig.rightArmPivot.rotation.y = punchPose.activeArmYaw;
        fallbackRig.leftArmPivot.rotation.x = punchPose.guardArmPitch;
      }
    } else {
      fallbackRig.leftArmPivot.rotation.x = state.blocking ? 0.65 : lArmPitch;
      fallbackRig.rightArmPivot.rotation.x = state.blocking ? 0.65 : rArmPitch;
      fallbackRig.leftArmPivot.rotation.y = 0;
      fallbackRig.rightArmPivot.rotation.y = 0;
    }
  }
}

function resetKaijuBody(k) {
  k.body.position.set(0, 0, 0);
  k.body.rotation.set(0, 0, 0);
}

// ---- IA: el Kaiju rodea las rocas en vez de chocar contra ellas ----
const KAIJU_AVOID_MARGIN = 3.0;

// Recibe la dirección hacia el objetivo (normalizada) y devuelve una dirección que rodea
// la roca más cercana que le bloquea el camino. Si se queda atascado, prueba el otro lado.
function steerAroundRocks(k, dir, distTarget, dt, walking) {
  const px = k.wrapper.position.x;
  const pz = k.wrapper.position.z;

  // detección de atasco: se mueve mucho menos de lo esperado mientras intenta caminar
  const moved = Math.hypot(px - k.prevX, pz - k.prevZ);
  k.prevX = px;
  k.prevZ = pz;
  if (walking && distTarget > 6 && moved < k.spec.speed * dt * 0.35) k.stuckTimer += dt;
  else k.stuckTimer = Math.max(0, k.stuckTimer - dt * 2);

  if (!walking) return dir;

  // roca más cercana que cruza el camino directo
  const look = Math.min(distTarget, 38);
  let blockT = Infinity;
  let blockPerp = 0;
  let blocked = false;
  for (const rk of rocks) {
    const rr = rk.r + KAIJU_RADIUS + KAIJU_AVOID_MARGIN;
    const rx = rk.x - px;
    const rz = rk.z - pz;
    const t = rx * dir.x + rz * dir.z;                 // distancia a lo largo del camino
    if (t < -rr * 0.3 || t - rr > look) continue;     // detrás o demasiado lejos
    const perp = rx * dir.z - rz * dir.x;              // desvío lateral de la roca
    if (Math.abs(perp) > rr) continue;                 // no está en el camino
    if (t < blockT) { blockT = t; blockPerp = perp; blocked = true; }
  }

  if (blocked) {
    if (k.avoidTimer <= 0) k.avoidSide = blockPerp >= 0 ? -1 : 1;   // rodear por el lado contrario a la roca
    k.avoidTimer = 1.0;
  } else {
    k.avoidTimer = Math.max(0, k.avoidTimer - dt);
  }

  // atascado: forzar un rodeo lateral y, si tampoco funciona, cambiar de lado
  if (k.stuckTimer > 0.5) {
    if (k.avoidSide === 0 || k.avoidTimer <= 0) k.avoidSide = Math.random() < 0.5 ? -1 : 1;
    else if (k.stuckTimer > 1.2) { k.avoidSide *= -1; k.stuckTimer = 0.3; }
    k.avoidTimer = 1.6;
  }

  if (k.avoidTimer > 0 && k.avoidSide !== 0) {
    const nx = dir.z;      // vector lateral (hacia el lado donde perp > 0)
    const nz = -dir.x;
    const w = k.stuckTimer > 0.5
      ? 1.8
      : (blocked ? THREE.MathUtils.clamp(1.5 - blockT / 40, 0.8, 1.5) : 0.6);
    return new THREE.Vector3(dir.x + nx * k.avoidSide * w, 0, dir.z + nz * k.avoidSide * w).normalize();
  }
  return dir;
}

function animateKaijus(dt) {
  for (let i = kaijus.length - 1; i >= 0; i--) {
    const k = kaijus[i];
    const toJaeger = new THREE.Vector3().subVectors(jaegerRoot.position, k.wrapper.position);
    toJaeger.y = 0;
    const distToJaeger = toJaeger.length();

    // Barra de vida: sigue al kaiju y mira siempre a la cámara
    k.uiGroup.position.copy(k.wrapper.position);
    k.uiGroup.position.y += k.spec.height + 2.5;
    k.uiGroup.quaternion.copy(camera.quaternion);

    if (k.animTimer > 0) k.animTimer -= dt;

    // Destello de daño
    if (k.hitGlow > 0) {
      k.hitGlow -= dt * 2.0;
      k.materials.forEach((mat) => {
        if (mat && mat.emissive) {
          if (mat.userData.originalEmissive === undefined) {
            mat.userData.originalEmissive = mat.emissive.getHex();
            mat.userData.originalIntensity = mat.emissiveIntensity;
          }
          mat.emissive.setHex(0xff0000);
          mat.emissiveIntensity = 1.5 + Math.max(0, k.hitGlow) * 2;
        }
      });
    } else {
      k.materials.forEach((mat) => {
        if (mat && mat.emissive) {
          if (mat.userData.originalEmissive === undefined) {
            mat.userData.originalEmissive = mat.emissive.getHex();
            mat.userData.originalIntensity = mat.emissiveIntensity;
          }
          mat.emissive.setHex(mat.userData.originalEmissive);
          mat.emissiveIntensity = mat.userData.originalIntensity;
        }
      });
    }

    // Objetivo: perseguir al Jaeger si está cerca, si no ir hacia el muro
    const chasing = distToJaeger < 60;
    const targetPos = chasing ? jaegerRoot.position : new THREE.Vector3(0, 0, 72);
    const moveDir = new THREE.Vector3().subVectors(targetPos, k.wrapper.position);
    moveDir.y = 0;

    // Dirección real de avance: rodea las rocas que haya en el camino
    const distTarget = moveDir.length();
    let steerDir = new THREE.Vector3();
    if (distTarget > 0.001) {
      const walkingNow = k.animState === 'walk' && !(chasing && distToJaeger <= k.spec.meleeRange * 0.85);
      steerDir = steerAroundRocks(k, moveDir.clone().divideScalar(distTarget), distTarget, dt, walkingNow);
    }

    // Orientación (camino más corto, sin saltos de ±π)
    const faceDir = k.animState === 'attack' ? toJaeger : steerDir;
    if (k.animState !== 'hit' && faceDir.lengthSq() > 0.001) {
      const desiredYaw = Math.atan2(-faceDir.x, -faceDir.z);
      let diff = desiredYaw - k.wrapper.rotation.y;
      diff = Math.atan2(Math.sin(diff), Math.cos(diff));
      k.wrapper.rotation.y += diff * Math.min(1, dt * 3.5);
    }

    // Máquina de estados
    if (k.animState === 'hit') {
      const shakeAmount = Math.sin(k.animTimer * 50) * 0.15;

      // Retrocede alejándose del Jaeger
      if (distToJaeger > 0.001) {
        const away = toJaeger.clone().normalize().multiplyScalar(-1);
        k.wrapper.position.addScaledVector(away, 6 * dt);
      }

      if (k.kRig) {
        if (k.kRig.torso) rotateKaijuBone(k.kRig.torso, -0.3, shakeAmount, 0, 0.2);
        if (k.kRig.head) rotateKaijuBone(k.kRig.head, -0.2, shakeAmount, 0, 0.2);
      } else {
        k.body.rotation.y = shakeAmount;
        k.body.position.z = Math.sin(k.animTimer * 60) * 0.5;
      }

      if (k.animTimer <= 0) {
        k.animState = 'walk';
        resetKaijuBody(k);
      }

    } else if (k.animState === 'attack') {
      const progress = 1.0 - (k.animTimer / 0.8);

      if (progress < 0.3) {
        const t = progress / 0.3;
        if (k.kRig) {
          if (k.kRig.torso) rotateKaijuBone(k.kRig.torso, -0.4 * t, 0, 0, 0.3);
          if (k.kRig.leftArm) rotateKaijuBone(k.kRig.leftArm, -1.0 * t, 0.5 * t, 0, 0.3);
          if (k.kRig.rightArm) rotateKaijuBone(k.kRig.rightArm, -1.0 * t, -0.5 * t, 0, 0.3);
        } else {
          k.body.position.z = 1.5 * t; // se echa hacia atrás
        }
      } else if (progress < 0.6) {
        const t = (progress - 0.3) / 0.3;
        if (k.kRig) {
          if (k.kRig.torso) rotateKaijuBone(k.kRig.torso, 0.5 * t, 0, 0, 0.4);
          if (k.kRig.leftArm) rotateKaijuBone(k.kRig.leftArm, 1.2 * t, -0.8 * t, 0, 0.4);
          if (k.kRig.rightArm) rotateKaijuBone(k.kRig.rightArm, 1.2 * t, 0.8 * t, 0, 0.4);
        } else {
          k.body.position.z = -2.5 * t; // zarpazo hacia adelante (-z local)
        }

        if (!k.hasDealtDamage && progress >= 0.42 && distToJaeger < k.spec.meleeRange + 4) {
          damageJaeger(k.spec.damage);
          k.hasDealtDamage = true;
        }
      } else {
        const t = (progress - 0.6) / 0.4;
        if (k.kRig) {
          if (k.kRig.torso) rotateKaijuBone(k.kRig.torso, 0.5 * (1 - t), 0, 0, 0.2);
          if (k.kRig.leftArm) rotateKaijuBone(k.kRig.leftArm, 1.2 * (1 - t), 0, 0, 0.2);
          if (k.kRig.rightArm) rotateKaijuBone(k.kRig.rightArm, 1.2 * (1 - t), 0, 0, 0.2);
        } else {
          k.body.position.z = -2.5 * (1 - t);
        }
      }

      if (k.animTimer <= 0) {
        k.animState = 'walk';
        k.attackTimer = 2.0 + Math.random() * 1.5;
        k.hasDealtDamage = false;
        resetKaijuBody(k);
      }

    } else {
      // Estado 'walk'
      k.walkCycle += dt * (k.spec.speed * 0.72);
      const stride = Math.sin(k.walkCycle) * 0.35;

      const kMoving = steerDir.lengthSq() > 0.001 && distToJaeger > k.spec.meleeRange * 0.85;
      if (kMoving) {
        k.wrapper.position.addScaledVector(steerDir, k.spec.speed * dt);

        // pisada: suena cuando la pierna llega al punto de contacto del ciclo de caminata
        const stepIdx = Math.floor((k.walkCycle - Math.PI / 2) / Math.PI);
        if (stepIdx !== k.stepIdx) {
          k.stepIdx = stepIdx;
          sfx.playKaijuStep(new THREE.Vector3(k.wrapper.position.x, 6, k.wrapper.position.z));
          const camDist = camera.position.distanceTo(k.wrapper.position);
          state.shake = Math.max(state.shake, 0.12 * THREE.MathUtils.clamp(1 - camDist / 100, 0, 1));
          const foot = k.wrapper.position.clone();
          foot.y = WATER_Y + 0.3;
          spawnParticles(foot, 0xcdeeff, 6, 12);
        }

        // voz del Kaiju cada cierto tiempo mientras avanza
        k.voiceTimer -= dt;
        if (k.voiceTimer <= 0) {
          k.voiceTimer = 5 + Math.random() * 4;
          sfx.playKaijuVoice(new THREE.Vector3(k.wrapper.position.x, 9, k.wrapper.position.z));
        }
      }

      if (k.kRig) {
        if (k.kRig.leftThigh) rotateKaijuBone(k.kRig.leftThigh, stride, 0, 0, 0.2);
        if (k.kRig.rightThigh) rotateKaijuBone(k.kRig.rightThigh, -stride, 0, 0, 0.2);
        if (k.kRig.leftCalf) rotateKaijuBone(k.kRig.leftCalf, Math.max(0, -stride) * 0.8, 0, 0, 0.2);
        if (k.kRig.rightCalf) rotateKaijuBone(k.kRig.rightCalf, Math.max(0, stride) * 0.8, 0, 0, 0.2);

        if (k.kRig.leftArm) rotateKaijuBone(k.kRig.leftArm, -stride * 0.55, 0, 0, 0.2);
        if (k.kRig.rightArm) rotateKaijuBone(k.kRig.rightArm, stride * 0.55, 0, 0, 0.2);

        if (k.kRig.torso) rotateKaijuBone(k.kRig.torso, 0.1, -stride * 0.1, stride * 0.05, 0.2);
        if (k.kRig.head) rotateKaijuBone(k.kRig.head, 0.1, stride * 0.15, 0, 0.2);

        k.kRig.tails.forEach((tBone, idx) => {
          rotateKaijuBone(tBone, 0, Math.sin(k.walkCycle * 0.65 + idx * 0.5) * 0.25, 0, 0.2);
        });
      } else {
        // Sin huesos detectados: se balancea todo el cuerpo (pivote)
        k.body.position.y = Math.abs(Math.sin(k.walkCycle)) * 1.5;
        k.body.rotation.z = Math.sin(k.walkCycle) * 0.08;
        k.body.rotation.x = Math.sin(k.walkCycle * 2) * 0.03;
      }

      // Decidir ataque
      k.attackTimer -= dt;
      if (k.attackTimer <= 0 && distToJaeger <= k.spec.meleeRange + 2) {
        k.animState = 'attack';
        k.animTimer = 0.8;
        k.hasDealtDamage = false;
        resetKaijuBody(k);
      } else if (k.attackTimer <= 0 && Math.random() < k.spec.rangedChance && distToJaeger < 55) {
        k.attackTimer = 2.5;
        // sale desde la boca (delante y arriba del cuerpo) hacia el pecho del Jaeger
        const fwd = new THREE.Vector3(0, 0, -1).applyAxisAngle(new THREE.Vector3(0, 1, 0), k.wrapper.rotation.y);
        const origin = k.wrapper.position.clone().addScaledVector(fwd, 5).add(new THREE.Vector3(0, 10, 0));
        const dir = jaegerRoot.position.clone().add(new THREE.Vector3(0, 9, 0)).sub(origin).normalize();
        const spit = createEnergyBolt('green', dir, 0.85);
        spit.position.copy(origin);
        scene.add(spit);
        enemyProjectiles.push({
          mesh: spit, vel: dir.clone().multiplyScalar(36),
          damage: k.spec.damage * 0.8, life: 2.2, trailAcc: 0, age: 0
        });
        muzzleFlash(origin, dir, 'green');
      }
    }

    resolveRockCollisions(k.wrapper.position, KAIJU_RADIUS, 0);
    k.wrapper.position.z = Math.min(k.wrapper.position.z, 66.5);

    if (k.wrapper.position.z >= 64) {
      state.wallHp = Math.max(0, state.wallHp - 9 * dt);
      if (state.wallHp <= 0 && !state.gameOver) {
        endGame('MURO COSTERO DESTRUIDO', `Otachi invadió la costa. Puntuación: ${state.score}`);
      }
    }
  }
}

function updateHud() {
  document.getElementById('hp-text').textContent = `${Math.round(state.hp)}%`;
  document.getElementById('hp-fill').style.width = `${state.hp}%`;
  document.getElementById('heat-text').textContent = `${Math.round(state.heat)}%`;
  document.getElementById('heat-fill').style.width = `${state.heat}%`;
  document.getElementById('wall-text').textContent = `${Math.round(state.wallHp)}%`;
  document.getElementById('wall-fill').style.width = `${state.wallHp}%`;
  document.getElementById('score-val').textContent = String(state.score).padStart(4, '0');

  document.getElementById('stat1-val').textContent = `W-${state.wave}`;
  document.getElementById('stat2-val').textContent = String(state.kaijusDefeated);

  if (state.cameraMode === 'cockpit') {
    const yawDeg = (((-(jaegerRoot.rotation.y + state.cockpitYawOffset) * 180) / Math.PI) % 360 + 360) % 360;
    document.getElementById('heading-readout').textContent = `RUMBO: ${String(Math.round(yawDeg)).padStart(3, '0')}°`;
    const nearest = kaijus.reduce((minD, k) => Math.min(minD, k.wrapper.position.distanceTo(jaegerRoot.position)), Infinity);
    document.getElementById('proximity-alert').textContent =
      nearest < 28 ? `ALERTA: OTACHI A ${Math.round(nearest)}m` : 'PERÍMETRO DESPEJADO';
  }
}

// ==========================================
// 8. ARRANQUE
// ==========================================
setJaegerMesh(buildFallbackJaeger(), 'MODELO: GIPSY MK-III (BASE)');
setCameraMode('follow');
hudEl.style.display = 'none';   // el HUD aparece al iniciar la partida

// Se cargan los modelos y las rocas; cuando terminan se habilita el botón del menú
Promise.allSettled([tryAutoLoadProjectModel(), preloadOtachiModel(), buildRocks(), sfx.loadAll()]).then(() => {
  btnStart.disabled = false;
  btnStart.textContent = 'INICIAR JUEGO';
});

const clock = new THREE.Clock();
function loop() {
  requestAnimationFrame(loop);
  try {
    const dt = Math.min(clock.getDelta(), 0.05);
    const elapsed = clock.elapsedTime;

    // En pausa se congela todo y solo se sigue dibujando la escena
    if (state.started && state.paused) {
      renderer.render(scene, camera);
      return;
    }

    // Océano
    // Olas grandes y suaves en la malla (con su normal exacta) + rizado fino con el mapa de normales
    const posAttr = oceanGeo.attributes.position;
    const nrmAttr = oceanGeo.attributes.normal;
    const WA = 0.22;
    for (let i = 0; i < posAttr.count; i++) {
      const bx = oceanBasePos[i * 3];
      const bz = oceanBasePos[i * 3 + 2];
      const pa = bx * 0.08 + elapsed * 1.6;
      const pb = bz * 0.08 + elapsed * 1.3;
      posAttr.setY(i, Math.sin(pa) * WA + Math.cos(pb) * WA);
      const dx = Math.cos(pa) * 0.08 * WA;
      const dz = -Math.sin(pb) * 0.08 * WA;
      const inv = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
      nrmAttr.setXYZ(i, -dx * inv, inv, -dz * inv);
    }
    posAttr.needsUpdate = true;
    nrmAttr.needsUpdate = true;
    waterNormal.offset.set(elapsed * 0.010, elapsed * 0.007);

    // Lluvia
    const rArr = rainGeo.attributes.position.array;
    for (let i = 0; i < rainCount; i++) {
      const b = i * 6;
      rArr[b + 1] -= 48 * dt;
      rArr[b + 4] -= 48 * dt;
      if (rArr[b + 1] < WATER_Y) {
        rArr[b + 1] = 80;
        rArr[b + 4] = 80 + RAIN_LEN;
      }
    }
    rainGeo.attributes.position.needsUpdate = true;

    if (state.started && !state.gameOver) {
      state.blocking = !!keys['KeyB'];   // mantener B para bloquear
      let moveForward = 0, moveRight = 0;
      if (keys['KeyW'] || keys['ArrowUp']) moveForward += 1;
      if (keys['KeyS'] || keys['ArrowDown']) moveForward -= 1;
      if (keys['KeyD'] || keys['ArrowRight']) moveRight += 1;
      if (keys['KeyA'] || keys['ArrowLeft']) moveRight -= 1;

      const moving = moveForward !== 0 || moveRight !== 0;
      state.running = !!(keys['ShiftLeft'] || keys['ShiftRight']) && moving;
      const maxSpeed = state.dashTimer > 0
        ? JAEGER_DASH_SPEED
        : (state.running ? JAEGER_RUN_SPEED : JAEGER_WALK_SPEED);
      const accel = state.dashTimer > 0 ? 22 : 7.5;

      const fInput = state.dashTimer > 0 && moveForward === 0 ? 1 : moveForward;
      const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(jaegerRoot.quaternion);
      const right = new THREE.Vector3(1, 0, 0).applyQuaternion(jaegerRoot.quaternion);
      const desiredVel = new THREE.Vector3()
        .addScaledVector(forward, fInput)
        .addScaledVector(right, moveRight);

      if (desiredVel.lengthSq() > 0.0001) {
        desiredVel.normalize().multiplyScalar(maxSpeed);
      }

      state.moveVel.lerp(desiredVel, Math.min(1, accel * dt));
      jaegerRoot.position.addScaledVector(state.moveVel, dt);

      const targetTurn = -moveRight * 1.45;
      state.turnVel = THREE.MathUtils.lerp(state.turnVel, targetTurn, Math.min(1, 7.5 * dt));
      jaegerRoot.rotation.y += state.turnVel * dt;

      // Salto y gravedad
      state.velY -= GRAVITY * dt;
      jaegerRoot.position.y += state.velY * dt;
      if (jaegerRoot.position.y <= 0) {
        if (!state.grounded) {
          sfx.playJaegerStep(false, 1.4);
          state.shake = Math.max(state.shake, 0.35);
          const lp = jaegerRoot.position.clone();
          lp.y = WATER_Y + 0.3;
          spawnParticles(lp, 0xcdeeff, 16, 14);
        }
        jaegerRoot.position.y = 0;
        state.velY = 0;
        state.grounded = true;
      } else {
        state.grounded = false;
      }

      // Colisión con las rocas (si vas en el aire por encima de una roca baja, la saltas)
      resolveRockCollisions(jaegerRoot.position, JAEGER_RADIUS, jaegerRoot.position.y);

      jaegerRoot.position.x = THREE.MathUtils.clamp(jaegerRoot.position.x, -75, 75);
      jaegerRoot.position.z = THREE.MathUtils.clamp(jaegerRoot.position.z, -65, 64);

      if (!state.overheated) state.heat = Math.max(0, state.heat - 7.5 * dt);

      animateJaeger(dt, moving, state.moveVel.length() / JAEGER_WALK_SPEED);
      animateKaijus(dt);
    }

    // Proyectiles del jugador
    for (let i = projectiles.length - 1; i >= 0; i--) {
      const p = projectiles[i];
      p.life -= dt;
      p.mesh.position.addScaledVector(p.vel, dt);
      emitBoltTrail(p, dt, 'cyan', 3.6);
      pulseBolt(p, 'cyan');
      let hit = false;

      for (let j = kaijus.length - 1; j >= 0; j--) {
        const kCenter = kaijus[j].wrapper.position.clone().add(new THREE.Vector3(0, 8, 0));
        if (p.mesh.position.distanceTo(kCenter) < 9.5) {
          damageKaiju(j, 34, p.vel.clone().normalize().multiplyScalar(10));
          hit = true;
          break;
        }
      }

      if (hit || p.life <= 0) {
        impactFx(p.mesh.position, 'cyan', hit ? 1 : 0.5);
        scene.remove(p.mesh);
        disposeBolt(p.mesh);
        projectiles.splice(i, 1);
      }
    }

    // Proyectiles enemigos (escupitajo de ácido del Otachi)
    for (let i = enemyProjectiles.length - 1; i >= 0; i--) {
      const ep = enemyProjectiles[i];
      ep.life -= dt;
      ep.mesh.position.addScaledVector(ep.vel, dt);
      emitBoltTrail(ep, dt, 'green', 3.0);
      pulseBolt(ep, 'green');
      const jCenter = jaegerRoot.position.clone().add(new THREE.Vector3(0, 9, 0));
      if (ep.mesh.position.distanceTo(jCenter) < 6.5) {
        damageJaeger(ep.damage, 'spit');
        impactFx(ep.mesh.position, 'green', 1.1);
        scene.remove(ep.mesh);
        disposeBolt(ep.mesh);
        enemyProjectiles.splice(i, 1);
        continue;
      }
      if (ep.life <= 0) {
        impactFx(ep.mesh.position, 'green', 0.5);
        scene.remove(ep.mesh);
        disposeBolt(ep.mesh);
        enemyProjectiles.splice(i, 1);
      }
    }

    // Partículas
    for (let i = particles.length - 1; i >= 0; i--) {
      const pt = particles[i];
      pt.life -= dt;
      pt.vel.y -= 28 * dt;
      pt.mesh.position.addScaledVector(pt.vel, dt);
      pt.mesh.scale.setScalar(Math.max(0.01, pt.life * 1.8));
      if (pt.life <= 0) {
        scene.remove(pt.mesh);
        particles.splice(i, 1);
      }
    }

    updateVfx(dt);

    // Cámara
    if (!state.started) {
      // Fondo del menú principal: cámara que se mece lentamente frente al Jaeger
      const a = Math.sin(elapsed * 0.15) * 0.8;
      camera.position.set(Math.sin(a) * 52, 20, 14 - Math.cos(a) * 52);
      camera.lookAt(0, 10, 14);
    } else if (state.cameraMode === 'cockpit') {
      const headBob = Math.abs(Math.sin(state.walkPhase)) * 0.24;
      const walkPitchBob = Math.sin(state.walkPhase * 2) * 0.015;
      const headRoll = Math.sin(state.walkPhase) * 0.025;
      const headPos = new THREE.Vector3(0, 15.9 + headBob, -1.6).applyQuaternion(jaegerRoot.quaternion);
      camera.position.copy(jaegerRoot.position).add(headPos);
      camera.rotation.y = jaegerRoot.rotation.y + state.cockpitYawOffset;
      camera.rotation.x = state.cockpitPitchOffset + walkPitchBob;
      camera.rotation.z = headRoll;
    } else if (state.cameraMode === 'follow') {
      const { desiredPos, desiredLook } = getFollowTargets();
      camera.position.lerp(desiredPos, Math.min(1, dt * 4.5));
      followLook.lerp(desiredLook, Math.min(1, dt * 7));
      // La cámara no atraviesa el muro costero
      camera.position.z = Math.min(camera.position.z, 66);
      camera.position.y = Math.max(camera.position.y, 4);
      camera.lookAt(followLook);
    } else {
      controls.update();
    }

    if (state.shake > 0) {
      camera.position.x += (Math.random() - 0.5) * state.shake * 2.2;
      camera.position.y += (Math.random() - 0.5) * state.shake * 2.2;
      state.shake = Math.max(0, state.shake - dt * 2.2);
    }

    sfx.update(camera);
    updateHud();
    renderer.render(scene, camera);
  } catch (err) {
    console.error('Error en cuadro de render:', err);
  }
}

loop();