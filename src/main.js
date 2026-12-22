// Boot, main loop and glue between simulation, view, HUD, input and audio.
import { SECRET_COUNT } from './secrets.js';
import { KEYS as ORGAN_KEYS, VERSES } from './organ.js';
import { Vector3 } from './three.js';
import { Game } from './game.js';
import { View } from './render.js';
import { HUD } from './hud.js';
import { Input } from './input.js';
import { AudioFX } from './audio.js';
import { createLayout } from './layout.js';
import { CAR_TYPES } from './vehicle.js';
import { stationFor } from './radio.js';
import { fmt, mmss } from './rng.js';
import { QUESTS, MAIN } from './mission.js';

const $ = (id) => document.getElementById(id);
const FIXED = 1 / 60;
const IDLE = { moveX: 0, moveY: 0, action: false, handbrake: false, horn: false, analog: true, camYaw: Math.PI };
const QUALITY_LABEL = { auto: 'Auto', saver: 'Batterisnål', pretty: 'Snygg' };

let layout, game, view, hud, input, audio;
let state = 'loading';          // loading | title | play | pause | offer | log | talk | end
let offerId = null, pendingOffer = null;
let pendingShop = false;          // Lasse's tuning shop (v0.8)
let talk = null, pendingTalk = null; // a conversation on screen: { id, pages, i, at }
const TALK_CAM = { camDX: 0 };       // the camera keeps easing in while people talk
let camYaw = Math.PI;
let acc = 0, lastRender = 0;
let wakeLock = null;
const settings = loadSettings();

function loadSettings() {
  const def = { sound: true, quality: 'auto', fps: false, drive: 'stick', radioOn: false }; // (v1.4) the car radio is off unless you turn it on
  try { return { ...def, ...JSON.parse(localStorage.getItem('gta7-settings') || '{}') }; } catch (_) { return def; }
}
function saveSettings() {
  try { localStorage.setItem('gta7-settings', JSON.stringify(settings)); } catch (_) { /* storage blocked */ }
}

// progress (money, finished missions, stats) stays on the phone between visits
const SAVE_KEY = 'gta7-progress';
function loadProgress() {
  try {
    const d = JSON.parse(localStorage.getItem(SAVE_KEY) || 'null');
    return d && d.v === 2 ? d : null;
  } catch (_) { return null; }
}
function saveProgress() {
  if (!game || !game.missionActive) return;
  try { localStorage.setItem(SAVE_KEY, JSON.stringify(game.mission.progress())); } catch (_) { /* storage blocked */ }
}
function clearProgress() {
  try { localStorage.removeItem(SAVE_KEY); } catch (_) { /* storage blocked */ }
}
// (v1.14.3) the saved game on the title screen: the main adventure and the side quests, counted from the quest
// list itself (it used to be a fixed list of the ten jobs from v0.9 – "10 av 10" for ever after)
const SIDE_IDS = QUESTS.filter((q) => q.side && !q.soon).map((q) => q.id);
const saveLine = (d) => {
  const done = new Set(d.done || []);
  const main = MAIN.filter((id) => done.has(id)).length, side = SIDE_IDS.filter((id) => done.has(id)).length;
  return [`Sparat spel · ${fmt(d.money || 0)} kr`, `Huvudäventyret ${main} av ${MAIN.length} · sidouppdrag ${side} av ${SIDE_IDS.length}`];
};

// ---------------------------------------------------------------- performance
const perf = {
  cap: 60, ema: 16.7, lowT: 0, goodT: 0, cool: 0, min: 0.7, max: 2, q: 'auto', frames: 0, t: 0, fps: 60,
  apply(q) {
    this.q = q;
    const dev = window.devicePixelRatio || 1;
    if (q === 'saver') { this.cap = 30; this.max = Math.min(dev, 1); view.setDpr(Math.min(dev, 0.85)); view.setFog(55, 190); }
    else if (q === 'pretty') { this.cap = 60; this.max = Math.min(dev, 2); view.setDpr(this.max); view.setFog(95, 330); }
    else { this.cap = 60; this.max = Math.min(dev, 2); view.setDpr(Math.min(dev, 1.35)); view.setFog(80, 285); }
    this.lowT = this.goodT = 0; this.cool = 2;
  },
  sample(dtRaw) {
    const ms = dtRaw * 1000;
    this.frames++; this.t += dtRaw;
    if (this.t >= 0.5) { this.fps = Math.round(this.frames / this.t); this.frames = 0; this.t = 0; }
    if (ms > 250 || this.q !== 'auto') return;
    this.ema = this.ema * 0.93 + ms * 0.07;
    this.cool -= dtRaw;
    if (this.ema > 22) { this.lowT += dtRaw; this.goodT = 0; } else if (this.ema < 17.8) { this.goodT += dtRaw; this.lowT = 0; }
    if (this.lowT > 1.2 && view.dpr > this.min) {
      view.setDpr(Math.max(this.min, view.dpr * 0.85));
      this.lowT = 0; this.ema = 16.7; this.cool = 20;
    } else if (this.goodT > 4 && this.cool <= 0 && view.dpr < this.max) {
      view.setDpr(Math.min(this.max, view.dpr + 0.15));
      this.goodT = 0;
    }
  },
};

// ---------------------------------------------------------------- boot
async function fontsReady(ms) {
  if (!document.fonts || !document.fonts.load) return;
  try {
    await Promise.race([
      Promise.all([document.fonts.load('800 40px "Big Shoulders Display"'), document.fonts.load('900 40px "Big Shoulders Display"')]),
      new Promise((r) => setTimeout(r, ms)),
    ]);
  } catch (_) { /* fall back to system fonts */ }
}

async function boot(hot) {
  await fontsReady(1800);
  layout = createLayout(7);
  try {
    view = new View($('c'), layout);
  } catch (err) {
    $('loading').querySelector('p').textContent = 'Din webbläsare kunde inte starta 3D-grafiken (WebGL2). Prova Chrome, Safari eller Firefox i senaste version.';
    throw err;
  }
  game = new Game({ layout, settings, missionActive: false });
  hud = new HUD($('game'), layout);
  input = new Input($('game'), { stickEl: $('stick'), knobEl: $('knob'), onKind: (k) => { hud.setKind(k); setTitleControls(k); } });
  hud.setKind(input.lastKind);
  setTitleControls(input.lastKind);
  audio = new AudioFX();
  audio.muted = !settings.sound;
  hud.onSms = () => audio.ping();
  hud.onOffer = (id) => openOffer(id);
  hud.onLog = () => openLog();
  hud.onObjective = () => { if (state === 'play' && game.missionActive && game.mission.askTip()) return; openLog(); }; // (v1.11) a tip for Arne's riddles
  wire(game);
  perf.apply(settings.quality);
  refreshMenu();
  new ResizeObserver(() => { view.resize(); hud.resize(); }).observe($('c'));
  window.addEventListener('orientationchange', () => setTimeout(() => { view.resize(); hud.resize(); }, 250));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { if (state === 'play') pause(); saveProgress(); audio.suspend(); }
    else { audio.resume(); if (state === 'play') requestWake(); }
  });
  bindUi();
  document.addEventListener('fullscreenchange', () => { refreshMenu(); setTimeout(() => { view.resize(); hud.resize(); }, 120); });
  $('loading').hidden = true;
  if (hot && hot.v === 2) {
    restoreInto(game, hot);
    startPlay(true);
  } else {
    state = 'title';
    $('title').hidden = false;
    const tip = $('iosTip');
    if (tip && isIOS() && !isStandalone()) tip.hidden = false;
    const saved = loadProgress();
    const info = $('saveInfo');
    if (saved && info) {
      const [l1, l2] = saveLine(saved);
      info.textContent = '';
      info.append(l1, document.createElement('br'), l2);
      info.hidden = false;
    }
    view.setFog(170, 520);
  }
  lastRender = performance.now();
  requestAnimationFrame(frame);
  window.claude?.hot?.snapshot?.(() => (game ? game.snapshot() : {}));
}

function restoreInto(g, data) {
  if (!g.mission.restore(data)) return false;
  hud.setMoney(g.money); hud.moneyShown = g.money; $('money').textContent = `${fmt(g.money)} kr`;
  return true;
}

function wire(g) {
  g.on('sms', (e) => hud.pushSms(e.from, e.text, e.color, e.offer));
  g.on('offer', (e) => { pendingOffer = e.id; }); // face to face: the card opens after this frame's steps
  g.on('talk', (e) => { pendingTalk = e; });
  g.on('shop', () => { pendingShop = true; });      // a conversation (the bench on the pier), same way
  g.on('tracked', () => hud.flashMap());
  g.on('objective', (e) => hud.objective(e.text));
  g.on('banner', (e) => {
    hud.banner(e.title, e.sub, e.amount, e.kind);
    if (e.kind === 'fail') { audio.fail(); buzz([80, 60, 80]); }
    else if (e.kind !== 'start') { audio.missionPassed(); buzz([30, 60, 30]); }
  });
  g.on('money', (e) => { hud.setMoney(e.total); if (e.delta > 0) setTimeout(() => audio.cash(), 650); });
  g.on('progress', () => saveProgress());
  g.on('fade', (e) => hud.fade(e.on));
  g.on('teleport', (e) => { view.rig.yaw = e.car.h; view.rig.manual = 0; view.rig.k = 1; });
  g.on('warp', (e) => { view.rig.yaw = e.h; view.rig.manual = 0; view.rig.k = 1; view.rig.blend = 1; }); // in or out of the tower
  g.on('keys', () => audio.jingle());
  g.on('caught', () => { audio.caught(); buzz([60, 40, 120]); });
  g.on('countdown', (e) => { hud.countdown(e.text, e.go); if (e.text) { audio.beep(e.go); buzz(e.go ? 60 : 25); } });
  g.on('checkpoint', () => audio.checkpoint());
  g.on('hint', (e) => hud.hint(e));
  g.on('toast', (e) => hud.toast(e.text, e.long));
  g.on('wanted', (e) => { hud.stars(e.stars); if (e.stars) audio.wanted(); });
  g.on('say', (e) => {
    hud.say(e.who, e.text);
    // the people in the story speak up (quietly, and only when they are close to you – not while they sing)
    const w = e.who;
    if (w && w.npc && w.body && !/^♪/.test(e.text) && Math.hypot(w.x - g.player.x, w.z - g.player.z) < 16) audio.voice(npcVoice(w), e.text, 0.045);
  });
  g.on('honk', (e) => {
    const d = Math.hypot(e.car.x - view.camera.position.x, e.car.z - view.camera.position.z);
    audio.honk(d);
    if (Math.random() < 0.55) hud.say(e.car, pick(['TUUUT!', 'Flytta på dig!', 'Hallå?!', 'Gå undan!', 'Vi har bråttom!']));
  });
  g.on('crash', (e) => {
    const d = Math.hypot(e.x - view.camera.position.x, e.z - view.camera.position.z);
    audio.crash(e.impact, e.player ? 1 : Math.max(0, 1 - d / 60));
    if (e.player) { view.rig.shake = Math.min(1.1, e.impact * 0.05); if (e.impact > 6) buzz(Math.min(60, e.impact * 3)); }
    if (e.impact > 6 && d < 80) view.sparks(e.x, 0.7, e.z, Math.min(14, Math.round(e.impact * 0.7)));
  });
  g.on('enterCar', (e) => { audio.door(); hud.street(CAR_TYPES[e.car.type].name); });
  g.on('exitCar', () => audio.door());
  g.on('horn', (e) => {
    if (e.car && e.car.spec.bike) { // your bell – or Jonte's, quieter further off (v1.0)
      if (e.on) audio.bell(e.car === g.player.car ? 1 : Math.max(0, 1 - Math.hypot(e.car.x - g.player.x, e.car.z - g.player.z) / 45));
    }
    else if (!e.other && g.mission.upgrades.has('tuta')) { if (e.on) audio.melody(); } // Lasse's melody horn (yours, not someone else's)
    else audio.horn(e.on);
  });
  g.on('ring', (e) => audio.phoneRing(Math.max(0, 1 - Math.hypot(e.x - g.player.x, e.z - g.player.z) / 32)));
  g.on('ollie', () => audio.clack(1));
  g.on('pedHit', (e) => { audio.thud(0.8); if (e.car === g.player.car) g.stats.pedsKnocked++; });
  g.on('playerHit', () => { audio.thud(1); view.rig.shake = 0.6; buzz(40); });
  g.on('stunt', (e) => { audio.stunt(); hud.banner('STUNTHOPP!', `${e.dist} meter i luften`, e.amount); });
  g.on('land', (e) => { if (e.impact > 2.5) { audio.thud(Math.min(1, e.impact / 9)); view.rig.shake = Math.min(0.8, e.impact * 0.05); } });
  g.on('wash', (e) => { view.washing = e.on; audio.washing(e.on); });
  g.on('salon', (e) => audio.salon(e.kind));       // Salong Saxen (v1.0): snip, buzz, dye, happy or not
  g.on('buns', (e) => view.bunBurst(e.x, e.z));    // Jonte comes off Arne's bike (v1.0) – or you, with the church buns (v1.10)
  g.on('organ', (e) => { if (e.kind === 'wrong') { audio.organWrong(e.k); buzz([40, 30, 40]); } else audio.organ(e.k, e.len, e.kind === 'demo' ? 0.075 : 0.09); }); // (v1.10) the chapel organ
  g.on('churchBell', () => { audio.churchBell(); buzz(25); });
  // (v1.11) Arnes skattjakt: the combination lock, the windmill's brake, the mortar, Arne's notes
  g.on('lock', (e) => { audio.lock(e.kind); if (e.kind === 'wrong') buzz([50, 40, 50]); else if (e.kind === 'open') buzz(30); });
  g.on('mill', (e) => { audio.mill(e.kind); if (e.kind === 'stop') { buzz(40); view.rig.shake = 0.25; } });
  g.on('pestle', () => { audio.pestle(); buzz(12); });
  g.on('paper', () => audio.paper());
  g.on('plate', (e) => { audio.plate(e.kind); if (e.kind === 'crash') buzz([40, 30, 60]); else if (e.kind === 'dry') buzz(10); }); // (v1.12) the washing-up
  g.on('knock', () => audio.knock());
  g.on('kitchen', (e) => { audio.kitchen(e.kind); if (e.kind === 'burnt' || e.kind === 'miss') buzz([40, 30, 40]); else if (e.kind === 'serve') buzz(15); }); // (v1.13) Fredagsrusningen
  g.on('mice', (e) => { audio.mice(e.kind); if (e.kind === 'catch') buzz(20); }); // (v1.13) Möss i kvarnen
  g.on('bun', (e) => { audio.bun(e.kind); if (e.kind === 'wrong') buzz([30, 30, 30]); else if (e.kind === 'drop') { buzz(40); view.rig.shake = 0.2; } else if (e.kind === 'give') buzz(12); }); // (v1.14) Den gyllene bullen
  g.on('ducks', (e) => { audio.ducks(e.kind); if (e.kind === 'take') buzz(15); });   // (v1.14) Ankorna i dammen
  g.on('skata', (e) => { audio.skata(e.kind); if (e.kind === 'hit') { buzz([40, 30, 40]); view.rig.shake = 0.25; } else if (e.kind === 'dive') buzz(20); }); // (v1.15) Skatans bo
  g.on('stairs', (e) => audio.stairs(e.up));
  g.on('bageri', (e) => { audio.bageri(e.kind); if (e.kind === 'knot') buzz(12); else if (e.kind === 'fire') { buzz([30, 40, 60]); view.rig.shake = 0.15; } }); // (v1.17) Bullbilens bageri
  g.on('tarp', (e) => { audio.tarp(e.bike); buzz(e.bike ? [15, 30, 15] : 10); }); // (v1.16) Birgers kaffe
  g.on('lamp', () => { audio.lamp(); buzz([20, 40, 60]); });
  g.on('photo', (e) => { audio.photo(e.kind); if (e.kind === 'snap') { flashPhoto(e.good); buzz(e.good ? [20, 30, 20] : 15); } }); // (v1.14) Odjurets bild
  // (v1.18) Sjubydagen: the bell, the waltz, the van, the belt and its emergency stop, fireworks – and the last scene's
  // black bars and credits
  g.on('forbud', (e) => { audio.forbud(e.kind); if (e.kind === 'ban') buzz([80, 60, 160]); }); // (v1.19)
  g.on('sjuby', (e) => {
    audio.sjuby(e.kind);
    if (e.kind === 'stop') { buzz([40, 30, 80]); view.rig.shake = 0.2; }
    else if (e.kind === 'plug') buzz([60, 40, 60]);
    else if (e.kind === 'bigboom') buzz(25);
    else if (e.kind === 'hang' || e.kind === 'take') buzz(12);
  });
  g.on('cinema', (e) => { $('game').classList.toggle('cinema', !!e.on); if (!e.on) $('credits').classList.remove('on'); });
  g.on('credits', (e) => {
    const c = $('credits');
    c.classList.remove('on');
    clearTimeout(creditT);
    if (!e.title) return;
    creditT = setTimeout(() => { $('crTitle').textContent = e.title; $('crSub').textContent = e.sub || ''; c.classList.toggle('last', !!e.last); c.classList.add('on'); }, 450);
  });
  g.on('endcard', (e) => showEnd(e.stats));
}

function pick(a) { return a[Math.floor(Math.random() * a.length)]; }
function buzz(p) { try { if (navigator.vibrate) navigator.vibrate(p); } catch (_) { /* not allowed */ } }

async function requestWake() {
  try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => (wakeLock = null)); } } catch (_) { /* refused */ }
}

// ---------------------------------------------------------------- states
// Phones: go full screen when the game starts (Android Chrome & co). iPhone Safari has no
// full screen API for pages – there the home-screen icon gives the same effect.
function isStandalone() {
  return matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches || navigator.standalone === true;
}
function tryFullscreen() {
  const el = document.documentElement;
  const touch = matchMedia('(pointer: coarse)').matches;
  if (!touch || isStandalone() || document.fullscreenElement || !document.fullscreenEnabled || !el.requestFullscreen) return;
  try { el.requestFullscreen({ navigationUI: 'hide' }).catch(() => {}); } catch (_) { /* not allowed here */ }
}
function isIOS() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function startPlay(skipIntro = false) {
  if (!skipIntro) {
    tryFullscreen();
    const saved = loadProgress();
    if (saved) restoreInto(game, saved);
  }
  audio.init();
  audio.setMuted(!settings.sound);
  requestWake();
  $('title').hidden = true;
  $('hud').hidden = false;
  input.enabled = true;
  if (!skipIntro) { game.missionActive = true; game.mission.t = 0; }
  else game.missionActive = true;
  view.rig.yaw = game.player.h;
  view.rig.startBlend();
  perf.apply(settings.quality);
  state = 'play';
  if (!settings.sound) setTimeout(() => hud.toast(`Ljudet är avstängt – ${input.lastKind === 'touch' ? 'tryck på LJUD AV uppe till höger' : 'tryck M'} för att slå på det`, true), 1200);
  hud.hint({ id: 'move', touch: 'Dra med vänster tumme för att gå. Dra på höger sida för att titta runt.', keys: 'Gå med WASD eller piltangenterna. Dra med musen för att titta runt.' });
}

function pause() {
  if (state !== 'play') return;
  state = 'pause';
  input.releaseAll();
  audio.horn(false);
  saveProgress();
  renderMissionList();
  armRestart(false);
  $('pausemenu').hidden = false;
  audio.suspend();
}

const QUEST_STATE = { active: 'Pågår', tracked: 'Följer', new: 'Nytt', waiting: 'Väntar', soon: 'Kommer snart', done: 'Klart' };

// the quests you know about and how far you have come with them
function renderMissionList() {
  const el = $('mList');
  if (!el) return;
  el.innerHTML = '';
  for (const m of game.mission.list()) {
    const li = document.createElement('li');
    li.className = 'm-' + m.state;
    const b = document.createElement('b'); b.textContent = m.letter; b.style.background = m.color;
    const t = document.createElement('span'); t.textContent = m.title;
    const st = document.createElement('em'); st.textContent = m.state === 'done' ? '✓' : QUEST_STATE[m.state];
    li.append(b, t, st);
    el.append(li);
  }
  const li = document.createElement('li');
  li.className = 'm-more';
  const more = document.createElement('button');
  more.type = 'button'; more.textContent = 'Välj uppdrag ›';
  more.addEventListener('click', (e) => { e.preventDefault(); openLog(); });
  li.append(more);
  el.append(li);
}

// ---------------------------------------------------------------- quest offers and the quest log
// both pause the game while they are open
function enterMenu(s) {
  state = s;
  input.releaseAll();
  audio.horn(false);
  audio.suspend();
}
function leaveMenu() {
  state = 'play';
  input.read(); // forget keys pressed while the menu was open (Esc, Enter…)
  lastRender = performance.now();
  audio.resume();
}

function openOffer(id) {
  if (state !== 'play') return;
  const q = game.mission.info(id);
  if (!q || game.mission.done.has(id)) return;
  offerId = id;
  const av = $('ofAv');
  av.textContent = q.letter; av.style.background = q.color;
  $('ofWho').textContent = q.who;
  $('ofKind').textContent = q.main ? 'Huvuduppdrag' : q.side ? 'Sidouppdrag' : 'Uppdrag';
  $('ofTitle').textContent = q.title.toUpperCase();
  $('ofText').textContent = q.text;
  $('ofReward').textContent = q.reward;
  $('ofWhere').textContent = q.where;
  const busy = $('ofBusy');
  busy.hidden = !q.busy;
  busy.textContent = q.busy ? `Du kör ${q.busy} just nu. Accepterar du följer du det här uppdraget när det är klart.` : '';
  enterMenu('offer');
  $('offer').hidden = false;
  try { $('ofAccept').focus({ preventScroll: true }); } catch (_) { /* old browsers */ }
}

function answerOffer(accept) {
  if (state !== 'offer') return;
  const id = offerId;
  offerId = null;
  $('offer').hidden = true;
  if (id) { if (accept) game.mission.accept(id); else game.mission.wait(id); }
  leaveMenu();
}

// ---------------------------------------------------------------- Lasse's tuning shop (v0.8)
function openShop() {
  if (state !== 'play') return;
  $('shMsg').textContent = 'Pengarna du tjänar på uppdragen kan du handla för här. Det du köper är ditt för alltid och funkar på alla bilar du kör.';
  renderShop();
  enterMenu('shop');
  $('shop').hidden = false;
}
function renderShop() {
  $('shMoney').textContent = `${fmt(game.money)} kr`;
  const ul = $('shList');
  ul.innerHTML = '';
  for (const it of game.mission.shopItems()) {
    const li = document.createElement('li');
    if (it.owned) li.className = 'owned';
    const nm = document.createElement('div'); nm.className = 'nm'; nm.textContent = `${it.name} · ${fmt(it.price)} kr`;
    const tx = document.createElement('div'); tx.className = 'tx'; tx.textContent = it.text;
    const b = document.createElement('button'); b.type = 'button'; b.dataset.id = it.id;
    b.textContent = it.owned ? 'KÖPT ✓' : 'KÖP';
    b.disabled = it.owned;
    li.append(nm, tx, b);
    ul.append(li);
  }
}
function buyItem(id) {
  if (state !== 'shop') return;
  const r = game.mission.buy(id);
  $('shMsg').textContent = r.msg;
  if (r.ok) { audio.cash(); buzz(30); hud.setMoney(game.money); }
  else audio.fail();
  renderShop();
}
function closeShop() {
  if (state !== 'shop') return;
  $('shop').hidden = true;
  leaveMenu();
}

function openLog() {
  if (state !== 'play' && state !== 'pause') return;
  $('pausemenu').hidden = true;
  game.mission.markSeen();
  renderLog();
  enterMenu('log');
  $('log').hidden = false;
}

function closeLog() {
  if (state !== 'log') return;
  $('log').hidden = true;
  leaveMenu();
}

function renderLog() {
  const ul = $('qList');
  ul.innerHTML = '';
  const list = game.mission.list();
  for (const q of list) {
    const li = document.createElement('li');
    li.className = 's-' + q.state;
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'q';
    const badge = document.createElement('b'); badge.textContent = q.letter; badge.style.background = q.color;
    const t = document.createElement('span'); t.className = 't';
    const title = document.createElement('strong'); title.textContent = q.title;
    const line = document.createElement('small'); line.textContent = `${q.who}${q.main ? ' · huvuduppdrag' : q.side ? ' · sidouppdrag' : ''} · ${q.line}`;
    t.append(title, line);
    const st = document.createElement('em'); st.textContent = q.state === 'done' ? 'Klart ✓' : QUEST_STATE[q.state];
    btn.append(badge, t, st);
    btn.disabled = q.state === 'done' || q.state === 'soon';
    btn.addEventListener('click', (e) => { e.preventDefault(); pickQuest(q); });
    li.append(btn);
    ul.append(li);
  }
  const msg = $('logMsg');
  msg.hidden = list.length > 0;
  msg.textContent = list.length ? '' : 'Inga uppdrag än. Håll utkik efter sms!';
}

// follow the quest you tapped (the GPS line shows up at once)
function pickQuest(q) {
  if (q.state === 'done' || q.state === 'soon') return;
  if (q.state !== 'active') game.mission.accept(q.id);
  closeLog();
}

// ---------------------------------------------------------------- conversations
// A dialogue box at the bottom of the screen, a page at a time (tap, or Enter/Space/E). The game
// waits meanwhile; only the camera keeps moving. The job is told when a page shows (fx) and when
// the last one is done.
// each speaker's voice pitch (v0.9) – everyone else gets one from their name
const VOICES = { Sanna: 300, Pino: 110, 'Tant Gun': 290, 'Någon på bänken': 250, Du: 205, Yasmin: 330, 'Fyrvaktaren Ingvar': 140, Melker: 185, 'Bagar-Bengt': 115, 'Lås-Leif': 155, 'Mjölnar-Majken': 270, Vera: 310, Jonte: 215, 'Polis-Pia': 250, Ronny: 135, Lasse: 150, Nova: 360, 'Novas mamma': 270, Birger: 125, 'Livräddar-Tove': 300, Alva: 380, Bosse: 340, Cleo: 390, Dante: 330, 'Direktör Dahlgren': 105, Köparen: 240, Hanna: 300, Ebbe: 420, 'Popcorn-Pelle': 170, 'Karusell-Kalle': 140, 'Maja vid Måsen': 330, 'Tivoli-Rut': 260, 'Kyrkoherde Inga': 235, 'Kapten Kardell': 215, 'Vakt Yngve': 120 };
function voiceOf(who) {
  if (VOICES[who]) return VOICES[who];
  let h = 0; for (const ch of String(who)) h = (h * 33 + ch.charCodeAt(0)) >>> 0;
  return 150 + (h % 160);
}

const NPC_VOICE = { 'fest-gun': 290, 'fest-ingvar': 140, fest: 220, sanna: 300, pino: 110, guest: 220, elsa: 280, 'flask-ingvar': 140, 'flask-dahl': 105, 'bengt-hunt': 115, inga: 235, 'church-gun': 290, 'church-yasmin': 330, 'church-bengt': 115, 'church-ingvar': 140, gun: 290, yasmin: 330, 'yasmin-out': 330, ingvar: 140, samuel: 185, 'samuel-out': 185, bengt: 115, 'bengt-out': 115, leif: 155, majken: 270, fia: 310, sander: 215, pia: 250, ronny: 135, 'lasse-out': 150, nova: 360, 'nova-mom': 270, birger: 125, tove: 300, 'kid-alva': 380, 'kid-bosse': 340, 'kid-cleo': 390, 'kid-dante': 330, 'kund-kim': 200, 'kund-bengt': 115, 'kund-lasse': 150, 'bengt-gate': 115, dahlgren: 105, buyer: 240, hanna: 300, ebbe: 420, pelle: 170, kalle: 140, maja: 330, rut: 260, kim: 200, signe: 275, folke: 125, knack: 150 };
function npcVoice(ped) { return NPC_VOICE[ped.npc] || voiceOf(ped.npc); }

function openTalk(e) {
  if (state !== 'play' || !e.pages || !e.pages.length) return;
  talk = { id: e.id, pages: e.pages, i: -1, at: 0 };
  enterMenu('talk');
  audio.resume(); // the harbour stays audible (and the keys jingle)
  try { document.activeElement && document.activeElement.blur && document.activeElement.blur(); } catch (_) { /* nothing focused */ }
  $('game').classList.add('talking');
  $('talk').hidden = false;
  audio.talkOpen();
  showPage(0);
}

function showPage(i) {
  const p = talk.pages[i];
  talk.i = i;
  talk.at = performance.now();
  const card = $('tkCard');
  card.classList.toggle('you', !!p.you);
  card.classList.toggle('note', !!p.note);   // (v1.11) Arne's notes and his letter: on old paper, in his hand
  const av = $('tkAv');
  av.textContent = p.letter; av.style.background = p.color;
  $('tkWho').textContent = p.who;
  $('tkText').textContent = p.text;
  const last = i === talk.pages.length - 1;
  $('tkNext').textContent = last ? (p.last || 'OK') : 'FORTSÄTT ›';
  $('tkStep').textContent = `${i + 1} / ${talk.pages.length}`;
  card.classList.remove('turn'); void card.offsetWidth; card.classList.add('turn');
  if (p.fx) game.mission.talkFx(talk.id, p.fx);
  if (p.note) { audio.voice(0, ''); audio.paper(); }   // (a note is read, not spoken)
  else audio.voice(voiceOf(p.who), p.text);
}

function nextTalk() {
  if (state !== 'talk' || !talk) return;
  if (performance.now() - talk.at < 260) return; // a double tap does not skip a page
  if (talk.i < talk.pages.length - 1) { showPage(talk.i + 1); return; }
  const id = talk.id;
  closeTalk();
  game.mission.talkDone(id);
}

function closeTalk() {
  talk = null;
  audio.voice(0, '');
  $('talk').hidden = true;
  $('game').classList.remove('talking');
  if (state === 'talk') leaveMenu();
}

// "Börja om" wipes the saved game, so it asks for a second tap
let restartArmed = false, restartTimer = 0;
function armRestart(on) {
  restartArmed = on;
  clearTimeout(restartTimer);
  const b = $('mRestart');
  b.textContent = on ? 'Tryck igen: radera allt och börja om' : 'Börja om';
  b.classList.toggle('danger', on);
  if (on) restartTimer = setTimeout(() => armRestart(false), 3500);
}

function resume() {
  $('pausemenu').hidden = true;
  $('endcard').hidden = true;
  state = 'play';
  lastRender = performance.now();
  audio.resume();
}

function restart() {
  armRestart(false);
  clearProgress();
  offerId = pendingOffer = null;
  talk = pendingTalk = null;
  $('pausemenu').hidden = true;
  $('endcard').hidden = true;
  $('offer').hidden = true;
  $('shop').hidden = true; pendingShop = false;
  $('log').hidden = true;
  $('talk').hidden = true;
  $('game').classList.remove('talking', 'cinema');
  audio.horn(false); audio.washing(false);
  view.washing = false;
  game = new Game({ layout, settings, missionActive: true });
  wire(game);
  hud.setMoney(0); hud.moneyShown = 0; $('money').textContent = '0 kr';
  hud.objective(''); hud.stars(0); hud.countdown(''); hud.fade(false);
  hud.sms.length = 0; hud.hintsSeen.clear();
  view.rig.yaw = game.player.h;
  view.rig.startBlend();
  state = 'play';
  lastRender = performance.now();
  audio.resume();
}

let creditT = 0;
function showEnd(s) {
  saveProgress();
  const rows = [
    ['Speltid', mmss(s.playTime || 0)],
    ['Pengar', `${fmt(s.money)} kr`],
    ['Bilar stulna', s.carsStolen],
    ['Krockar', s.crashes],
    ['Toppfart', `${Math.round(s.maxSpeed)} km/h`],
    ['Körsträcka', `${(s.driven / 1000).toFixed(1).replace('.', ',')} km`],
    ['Pizzor levererade', s.pizzas || 0],
    ['Gatloppet', s.raceTime != null ? mmss(s.raceTime) : '–'],
    ['Bullbilen', s.bikeEscaped ? 'Skakad av' : s.bikeEscaped === false ? 'Hack i häl' : '–'],
    ['Ägg till fyren', s.eggsDelivered != null ? `${s.eggsDelivered} av 12 hela` : '–'],
    ['Kassaskåpet', s.safeEscaped ? 'Rent ut' : s.safeEscaped === false ? 'Jagad hela vägen' : '–'],
    ['Längsta hopp', s.bestJump ? `${s.bestJump} m` : '–'],
    ['Bullfabriken', s.factoryFound ? 'Avslöjad!' : '–'],
    ['Salong Saxen', s.salonHappy != null ? `${s.salonHappy} av 3 nöjda` : '–'],
    ['Cykeltjuven Jonte', s.sanderCaught ? 'Fast!' : '–'],
    ['Cykelgömman', s.hideoutFound ? 'Avslöjad!' : '–'],
    ['Cyklar hem', s.bikesHome != null ? `${s.bikesHome} av 3` : '–'],
    ['Konsertbiljetten', s.concert != null ? `${s.concert} s över` : '–'],
    ['Spidern hem', s.spiderCond != null ? `${s.spiderCond} % hel` : '–'],
    ['Badhyttsgåtan', s.hutTries != null ? `${s.hutTries} försök` : '–'],
    ['Kyrkkaffet', s.churchBuns != null ? `${s.churchBuns} bullar · ${s.psalmWrong ? `${s.psalmWrong} fel` : 'felfri psalm'}` : '–'],
    ['Arnes skattjakt', s.huntSolo != null ? `${s.huntSolo} av 4 gåtor utan tips${s.huntOnTime ? ', i tid till telefonen' : ''}` : '–'],
    ['Flaskposten', s.flaskDried != null ? `${s.flaskDried} tallrikar torkade, ${s.flaskBroken || 0} sönder` : '–'],
    ['Den gyllene bullen', s.guldVote ? `${s.guldVote === 'dahl' ? 'Dahlgren' : 'Bengt'} vann${s.guldCrushed ? ', stött kardemumma' : ''}` : '–'],
    ['Skatans bo', s.skatDives != null ? (s.skatDives ? `skatan dök ${s.skatDives} ${s.skatDives === 1 ? 'gång' : 'gånger'}` : 'skatan dök aldrig') : '–'],
    ['Birgers kaffe', s.kaffeBikes ? `${s.kaffeBikes} cyklar hem${s.skateNova ? ', skateboarden till Nova' : ''}` : '–'],
    ['Bullbilens bageri', s.bageriKnots != null ? `${s.bageriKnots} av 12 bullar knutna` : '–'],
    ['Sjubydagen', s.sjubyLeft != null ? `bandet stoppat ${s.sjubyLeft} s från ugnen${s.sjubyTries > 1 ? ` (${s.sjubyTries}:e försöket)` : ''}` : '–'],
    ['Ankorna i dammen', s.ankor && s.ankor.done ? 'Alla fem hemma' : '–'],
    ['Odjurets bild', s.odjur ? `3 bra bilder på ${s.odjur.shots} försök` : '–'],
    ['Hemligheter', `${(s.secrets || []).length} av ${SECRET_COUNT}`],
  ];
  const grid = $('endStats');
  grid.innerHTML = '';
  for (const [k, v] of rows) {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    grid.append(dt, dd);
  }
  $('endcard').hidden = false;
  state = 'end';
  input.releaseAll();
  audio.horn(false);
}

// ---------------------------------------------------------------- the organ (v1.10)
// Five keys at the bottom of the screen while you sit at the chapel organ. The organ itself (organ.js)
// lives in the simulation: it lights its keys and says whose turn it is; this only draws that and
// passes your taps on.
let organShown = false, organDraw = '';
const ORGAN_TITLE = { intro: 'LYSSNA PÅ INGA', demo: 'LYSSNA…', turn: 'DIN TUR!', good: 'FINT!', wrong: 'OJ – FEL TON', final: 'HELA KAPELLET SJUNGER', done: 'AMEN!', free: 'SPELA FRITT' };
function organKey(k) {
  if (state !== 'play' || !game || !game.indoors.organ.open) return;
  const r = game.indoors.organ.press(k);
  if (r === 'ok' || r === 'verse' || r === 'free') buzz(12);
}
function organStop() { if (state === 'play' && game) game.indoors.organStop(); }
function syncOrgan() {
  const O = game && game.indoors.organ;
  const show = !!(O && O.open && state === 'play');
  if (show !== organShown) {
    organShown = show;
    $('organ').hidden = !show;
    $('game').classList.toggle('organing', show);
    organDraw = '';
  }
  if (!show) return;
  const free = O.mode === 'free';
  const n = free ? 0 : O.notes.length, done = O.phase === 'turn' ? O.pos : O.phase === 'good' || O.phase === 'final' || O.phase === 'done' ? n : 0;
  const key = `${O.phase}|${O.verse}|${done}|${O.lit}|${O.litKind}|${input.lastKind}`;
  if (key === organDraw) return;
  organDraw = key;
  $('ogKick').textContent = free ? 'ORGELN · SÖDERHOLMENS KAPELL' : O.phase === 'final' || O.phase === 'done' ? 'PSALMEN · ALLA VERSERNA' : `PSALMEN · VERS ${Math.min(VERSES.length, O.verse + 1)} AV ${VERSES.length}`;
  $('ogTitle').textContent = ORGAN_TITLE[O.phase] || '';
  const touch = input.lastKind === 'touch';
  $('ogHint').textContent = free ? (touch ? 'Spela vad du vill!' : 'Spela vad du vill – tangenterna 1–5. Backsteg: sluta.')
    : O.phase === 'turn' ? (touch ? 'Tryck på tangenterna i samma ordning som Inga sjöng.' : 'Samma ordning som Inga sjöng – tangenterna 1–5 eller musen.')
      : O.phase === 'wrong' ? 'Inga sjunger versen en gång till.' : O.phase === 'final' ? '♪ ♫ ♪' : 'Titta vilka tangenter som lyser.';
  const dots = $('ogDots');
  if (dots.childElementCount !== n) { dots.innerHTML = ''; for (let i = 0; i < n; i++) dots.append(document.createElement('i')); }
  for (let i = 0; i < n; i++) dots.children[i].className = i < done ? 'on' : '';
  const keys = $('ogKeys').children;
  for (let i = 0; i < keys.length; i++) {
    const el = keys[i];
    el.classList.toggle('lit', O.lit === i && O.litKind !== 'wrong');
    el.classList.toggle('wrong', O.lit === i && O.litKind === 'wrong');
    el.classList.toggle('mine', O.lit === i && (O.litKind === 'play' || O.litKind === 'final'));
  }
  $('organ').classList.toggle('turn', O.phase === 'turn' || free);
}

// ---------------------------------------------------------------- the combination lock (v1.11)
// Number wheels at the bottom of the screen while you stand at one of Arne's locks. The lock itself
// (lock.js) is in the simulation (game.lock); this draws it and passes your taps on.
let lockShown = false, lockDraw = '', lockObj = null;
function lockNow() { return state === 'play' && game && game.lock && game.lock.open ? game.lock : null; }
function lockTurn(i, d) { const L = lockNow(); if (L) L.turn(i, d); }
function lockType(n) { const L = lockNow(); if (L) L.type(n); }
function lockTry() { const L = lockNow(); if (L) L.tryOpen(); }
function lockStop() { const L = lockNow(); if (L) L.stop(); }
// ---------------------------------------------------------------- the order slips (v1.13)
// In Pizzeria Sjuan's kitchen ("Fredagsrusningen"): one paper slip per open order, with what goes on it
// and how long the guest will wait. The job (kitchen.js) has the orders; this only draws them.
let ticketsKey = null;
function syncTickets() {
  const job = state === 'play' && game && game.mission.active && game.mission.active.id === 'fredag' ? game.mission.active : null;
  const T = job ? job.tickets : null;
  const el = $('tickets');
  if (!T || !T.length) { if (ticketsKey !== '') { ticketsKey = ''; el.hidden = true; el.innerHTML = ''; } return; }
  const key = T.map((t) => t.id).join(',');
  if (key !== ticketsKey) {
    ticketsKey = key;
    el.hidden = false;
    el.innerHTML = T.map((t) => `<div class="tkt"><b>${t.name}</b><i>${t.top.length ? t.top.join(' · ') : 'bara ost och tomat'}</i><small>${t.who}</small><div class="bar"><span></span></div></div>`).join('');
  }
  T.forEach((t, i) => {
    const d = el.children[i]; if (!d) return;
    d.querySelector('.bar span').style.width = `${Math.round(t.k * 100)}%`;
    d.classList.toggle('late', t.k < 0.5); d.classList.toggle('urgent', t.k < 0.22);
  });
}

// ---------------------------------------------------------------- the viewfinder (v1.14)
// Nova's mother's old camera, out at the end of the pier ("Odjurets bild"): corners, a cross, how many
// pictures are left and how many good ones you have. The job (odjuret.js) has it all; this only draws it.
let vfKey = null;
function flashPhoto(good) {
  const f = $('vfFlash'); if (!f) return;
  f.classList.remove('on'); void f.offsetWidth; f.classList.add('on');
  f.classList.toggle('good', !!good);
}
function syncViewfinder() {
  const job = state === 'play' && game && game.mission.active && game.mission.active.id === 'odjuret' ? game.mission.active : null;
  const V = job ? job.viewfinder : null;
  const el = $('viewfinder');
  if (!V) { if (vfKey !== '') { vfKey = ''; el.hidden = true; } return; }
  const WORD = { bra: 'BRA BILD!', suddig: 'SUDDIG …', stock: 'EN STOCK.', vatten: 'BARA VATTEN', samma: 'SAMMA IGEN' };
  const key = `${V.film}|${V.good}|${V.last}`;
  if (key === vfKey) return;
  vfKey = key; el.hidden = false;
  $('vfFilm').textContent = `${V.film} BILDER KVAR`;
  $('vfGood').textContent = `BRA: ${V.good} / ${V.need}`;
  const w = $('vfWord'); w.textContent = V.last ? WORD[V.last] : ''; w.className = V.last === 'bra' ? 'good' : '';
}

function syncLock() {
  const L = game && game.lock;
  const show = !!(L && L.open && state === 'play');
  if (show !== lockShown) {
    lockShown = show;
    $('lock').hidden = !show;
    $('game').classList.toggle('locking', show);
    lockDraw = '';
  }
  if (!show) return;
  if (L !== lockObj || $('lkWheels').childElementCount !== L.n) {
    lockObj = L;
    const box = $('lkWheels');
    box.innerHTML = '';
    for (let i = 0; i < L.n; i++) {
      const w = document.createElement('div');
      w.className = 'lk-wheel';
      const up = document.createElement('button'); up.type = 'button'; up.textContent = '▲'; up.setAttribute('aria-label', `Hjul ${i + 1} upp`);
      const dn = document.createElement('button'); dn.type = 'button'; dn.textContent = '▼'; dn.setAttribute('aria-label', `Hjul ${i + 1} ned`);
      const b = document.createElement('b');
      up.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); lockTurn(i, 1); });
      dn.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); lockTurn(i, -1); });
      b.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); lockTurn(i, 1); });
      w.append(up, b, dn);
      box.append(w);
    }
    lockDraw = '';
  }
  const key = `${L.value}|${L.sel}|${L.state}|${L.tries}|${input.lastKind}`;
  if (key === lockDraw) return;
  lockDraw = key;
  $('lkKick').textContent = L.kicker;
  $('lkTitle').textContent = L.state === 'right' ? 'DEN GICK UPP!' : L.state === 'wrong' ? 'FEL KOD' : L.title;
  $('lkHint').textContent = L.line + (input.lastKind === 'touch' ? '' : ' (Siffertangenterna, Enter öppnar.)');
  const ws = $('lkWheels').children;
  for (let i = 0; i < ws.length; i++) { ws[i].querySelector('b').textContent = L.wheels[i]; ws[i].classList.toggle('sel', i === L.sel && input.lastKind !== 'touch'); }
  const el = $('lock');
  el.classList.toggle('wrong', L.state === 'wrong');
  el.classList.toggle('right', L.state === 'right');
}

// ---------------------------------------------------------------- UI
function setTitleControls(kind) {
  const el = $('titleControls');
  if (!el) return;
  el.innerHTML = kind === 'touch'
    ? '<span><b>Vänster tumme</b> gå och kör</span><span><b>Höger sida</b> knappar, dra för att titta</span>'
    : '<span><kbd>WASD</kbd> gå och kör</span><span><kbd>E</kbd> stjäl / kliv ur</span><span><kbd>Mellanslag</kbd> handbroms</span><span><kbd>U</kbd> uppdrag</span><span><kbd>Esc</kbd> paus</span>';
}

// (v1.3) sound on/off – from the pause menu, M on the keyboard or the LJUD AV badge – always says so on screen
function toggleSound(say = true) {
  settings.sound = !settings.sound;
  audio.setMuted(!settings.sound);
  saveSettings(); refreshMenu();
  if (say && hud) hud.toast(settings.sound ? 'Ljud på' : `Ljud av – ${input && input.lastKind === 'touch' ? 'tryck på LJUD AV' : 'tryck M'} för att slå på igen`, !settings.sound);
}
function toggleRadio() {
  settings.radioOn = !settings.radioOn;
  saveSettings(); refreshMenu();
  if (hud) hud.toast(settings.radioOn ? 'Bilradion på' : 'Bilradion av', false);
}

function refreshMenu() {
  $('mSound').textContent = `Ljud: ${settings.sound ? 'På' : 'Av'}`;
  $('mRadio').textContent = `Bilradio: ${settings.radioOn ? 'På' : 'Av'}`;
  $('muted').hidden = settings.sound;
  $('mDrive').textContent = `Körkontroll: ${settings.drive === 'pedals' ? 'Pedaler' : 'Spak'}`;
  $('mQuality').textContent = `Grafik: ${QUALITY_LABEL[settings.quality]}`;
  $('mFps').textContent = `Visa FPS: ${settings.fps ? 'På' : 'Av'}`;
  $('fps').hidden = !settings.fps;
  $('game').classList.toggle('pedals', settings.drive === 'pedals');
  const fs = $('mFull');
  fs.hidden = !document.fullscreenEnabled;
  fs.textContent = document.fullscreenElement ? 'Lämna helskärm' : 'Helskärm';
}

function bindUi() {
  const on = (id, fn) => $(id).addEventListener('click', (e) => { e.preventDefault(); fn(); });
  on('play', () => startPlay());
  $('title').addEventListener('pointerup', (e) => { if (!e.target.closest('button, a') && state === 'title') startPlay(); });
  on('mResume', resume);
  on('mRestart', () => { if (restartArmed) restart(); else armRestart(true); });
  on('mSound', () => toggleSound(false));
  on('mRadio', () => { settings.radioOn = !settings.radioOn; saveSettings(); refreshMenu(); });
  $('muted').addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (!settings.sound) toggleSound(); });
  on('mDrive', () => { settings.drive = settings.drive === 'pedals' ? 'stick' : 'pedals'; game.settings.drive = settings.drive; saveSettings(); refreshMenu(); });
  on('mQuality', () => {
    const order = ['auto', 'saver', 'pretty'];
    settings.quality = order[(order.indexOf(settings.quality) + 1) % order.length];
    perf.apply(settings.quality); saveSettings(); refreshMenu();
  });
  on('mFps', () => { settings.fps = !settings.fps; saveSettings(); refreshMenu(); });
  on('mFull', async () => {
    try { if (document.fullscreenElement) await document.exitFullscreen(); else await $('game').requestFullscreen(); } catch (_) { /* not allowed here */ }
    setTimeout(refreshMenu, 300);
  });
  on('eContinue', resume);
  on('eRestart', restart);
  on('ofAccept', () => answerOffer(true));
  on('shClose', () => closeShop());
  $('shList').addEventListener('click', (e) => { const b = e.target.closest('button[data-id]'); if (b) buyItem(b.dataset.id); });
  on('ofWait', () => answerOffer(false));
  on('logClose', closeLog);
  $('talk').addEventListener('click', (e) => { e.preventDefault(); nextTalk(); }); // anywhere on the screen (the button too)
  // (v1.10) the organ's keys: on the press, not the click, so a quick tune keeps up
  ORGAN_KEYS.forEach((name, k) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'og-key'; b.dataset.k = k;
    b.setAttribute('aria-label', `Tangent ${name}`);
    b.innerHTML = `<i></i><span>${name}</span><small>${k + 1}</small>`;
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); organKey(k); });
    $('ogKeys').append(b);
  });
  on('ogStop', organStop);
  on('lkOpen', lockTry);
  on('lkStop', lockStop);
  window.addEventListener('keydown', (e) => {
    if (state === 'offer' && e.code === 'Escape') { e.preventDefault(); answerOffer(false); }
    if (state === 'shop' && e.code === 'Escape') { e.preventDefault(); closeShop(); }
    else if (state === 'log' && (e.code === 'Escape' || e.code === 'KeyU')) { e.preventDefault(); closeLog(); }
    else if (state === 'talk' && !e.repeat && ['Enter', 'NumpadEnter', 'Space', 'KeyE', 'KeyF', 'KeyJ', 'ArrowRight'].includes(e.code)) { e.preventDefault(); nextTalk(); }
    else if (lockShown && state === 'play' && !e.repeat) {
      const L = lockNow(), d = /^(?:Digit|Numpad)([0-9])$/.exec(e.code);
      if (!L) return;
      if (d) { e.preventDefault(); L.type(+d[1]); }
      else if (e.code === 'Enter' || e.code === 'NumpadEnter') { e.preventDefault(); L.tryOpen(); }
      else if (e.code === 'Backspace') { e.preventDefault(); L.stop(); }
      else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') { e.preventDefault(); L.select(L.sel + (e.code === 'ArrowRight' ? 1 : -1)); lockDraw = ''; }
      else if (e.code === 'ArrowUp' || e.code === 'ArrowDown') { e.preventDefault(); L.turn(L.sel, e.code === 'ArrowUp' ? 1 : -1); }
    }
    else if (organShown && state === 'play' && !e.repeat) {
      const d = /^(?:Digit|Numpad)([1-5])$/.exec(e.code);
      if (d) { e.preventDefault(); organKey(+d[1] - 1); }
      else if (e.code === 'Backspace') { e.preventDefault(); organStop(); }
    }
  });
}

// (v1.3) the car radio: the station of the car you sit in, its name on screen when it comes on
let radioCar = null;
function playRadio() {
  const p = game.player, car = p.inCar && !game.indoor ? p.car : null;
  const S = settings.radioOn ? stationFor(car) : null;
  if (S && car !== radioCar) hud.toast(`Bilradio: ${S.name}`, false);
  radioCar = S ? car : null;
  audio.setRadio(S);
}

// ---------------------------------------------------------------- loop
function frame(now) {
  requestAnimationFrame(frame);
  const minMs = 1000 / perf.cap - 1.5;
  if (now - lastRender < minMs) return;
  const dtRaw = Math.max(0, (now - lastRender) / 1000);
  lastRender = now;
  const dt = Math.min(0.1, dtRaw);
  perf.sample(dtRaw);

  if (state === 'play') {
    const inp = input.read();
    if (inp.pause) { pause(); return; }
    if (inp.log) { openLog(); return; }
    if (inp.answer && hud.smsShown && hud.smsShown.offer) { openOffer(hud.smsShown.offer); return; }
    if (inp.mute) toggleSound();
    if (inp.radio) toggleRadio();
    inp.camYaw = camYaw;
    inp.touch = input.lastKind === 'touch'; // the street race is kinder to touch drivers
    acc += dt;
    let n = 0;
    while (acc >= FIXED && n < 5 && state === 'play') { game.step(FIXED, inp); inp.action = false; acc -= FIXED; n++; }
    if (n >= 5) acc = 0;
    if (pendingTalk) { const t = pendingTalk; pendingTalk = null; openTalk(t); }
    else if (pendingOffer) { const id = pendingOffer; pendingOffer = null; openOffer(id); }
    else if (pendingShop) { pendingShop = false; openShop(); }
    camYaw = view.rig.update(dt, game, inp, view.camera.aspect, game.world);
    playRadio();
    audio.update(dt, game);
  } else if (state === 'talk') {
    camYaw = view.rig.update(dt, game, TALK_CAM, view.camera.aspect, game.world);
  } else if (state === 'title') {
    acc += dt;
    let n = 0;
    while (acc >= FIXED && n < 3) { game.step(FIXED, IDLE); acc -= FIXED; n++; }
    if (n >= 3) acc = 0;
    view.rig.title(dt);
  }
  const cam = view.camera;
  game.view.x = cam.position.x; game.view.z = cam.position.z;
  cam.getWorldDirection(tmpDir);
  const l = Math.hypot(tmpDir.x, tmpDir.z) || 1;
  game.view.fx = tmpDir.x / l; game.view.fz = tmpDir.z / l; game.view.valid = true;

  const simDt = state === 'play' || state === 'title' ? dt : 0;
  view.sync(game, state === 'talk' ? dt : simDt); // the sea keeps moving while people talk
  if (state !== 'title' && state !== 'loading') {
    const st = settings.fps ? view.stats : null;
    hud.update(simDt, game, view, camYaw, st ? `${perf.fps} fps · ${view.dpr.toFixed(2)}x · ${st.calls} dc · ${(st.tris / 1000).toFixed(0)}k tri` : null);
  }
  syncOrgan();
  syncLock();
  syncTickets();
  syncViewfinder();
  view.render();
}
const tmpDir = new Vector3();

// debug handle for automated tests
window.__gta = {
  get game() { return game; }, get view() { return view; }, get state() { return state; }, get perf() { return perf; },
  start: () => startPlay(), pause, resume, restart, openLog, openOffer, nextTalk, openShop, buyItem, closeShop, get hud() { return hud; }, get talk() { return talk; },
  organKey, organStop, lockTurn, lockType, lockTry, lockStop, askTip: () => game.mission.askTip(),
};

const start = (data) => boot(data || {}).catch((e) => { console.error(e); window.__gtaFel?.(e); }); // (v1.19.2) the loading screen says what went wrong
if (window.claude?.hot?.ready) window.claude.hot.ready(start);
else start(window.claude?.hot?.data ?? {});
