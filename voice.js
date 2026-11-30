// Spoken directions, read by a voice on the device: the one picked in
// Settings > Voice, or else the best British voice it has.

let preferred = null; // a voice's name, or null for automatic

/** Call from a tap (Start, the speaker button): lets later announcements play
    without one, and through an iPhone's silent switch. */
export function unlockAudio() {
  playThroughSilent();
  window.speechSynthesis?.speak(new SpeechSynthesisUtterance(''));
}

// An iPhone on silent mutes Safari's speech, as it does a game's sounds. Asking
// for "playback" audio, the kind music and video use, gets past that: the Audio
// Session API on iOS 17 and later, and a moment of silence through an <audio>
// element (from the tap) on older ones. Only on iPhones and iPads: nothing else
// has the switch, and a Mac would show the silent clip in Now Playing.
const APPLE_TOUCH = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// A twentieth of a second of silence: an 8 kHz, 8-bit mono WAV.
const SILENCE = 'data:audio/wav;base64,UklGRrQBAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YZABAACA' + 'gICA'.repeat(133);
let silence = null;

function playThroughSilent() {
  if (!APPLE_TOUCH) return;
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  silence ??= new Audio(SILENCE);
  silence.play().catch(() => {});
}

/** Text as it should be read aloud: route codes spelled out, bracketed asides dropped. */
export function spoken(text) {
  return text
    .replace(/\s*\([^)]*\)/g, '')                      // "Cycleway Link (C6-Kings Cross)"
    .replace(/\s+-\s+[^,]*/g, '')                       // "Voltaire Road - LB Lambeth", "CS7 - Streetspace upgrade"
    .replace(/\b(CS|C|Q|LCN|NCN) ?(\d+)\b/g, (_, l, n) => `${l.split('').join(' ')} ${n}`)
    .replace(/\s*\/\s*/g, ', ')
    .replace(/\s*·\s*/g, ', ')
    .replace(/\bU-turn\b/g, 'U turn');
}

/** Speak now, cutting off anything still being said. `voiceName` tries a voice out. */
export function say(text, { voiceName } = {}) {
  if (!window.speechSynthesis) return;
  speechSynthesis.cancel(); // newest instruction wins
  const u = new SpeechSynthesisUtterance(spoken(text));
  const voice = voiceName ? allVoices().find((v) => v.name === voiceName) : currentVoice();
  if (voice) u.voice = voice;
  u.lang = voice?.lang ?? 'en-GB';
  u.rate = 1.0;
  speechSynthesis.speak(u);
}

/** Stop speaking, and hand the phone's audio back to the silent switch. */
export function stop() {
  window.speechSynthesis?.cancel();
  if (APPLE_TOUCH && navigator.audioSession) navigator.audioSession.type = 'auto';
}

/** Use this voice for directions (by name), or null for the automatic choice. */
export function preferVoice(name) {
  preferred = name;
}

/** The voice directions will use. */
export function currentVoice() {
  return (preferred && allVoices().find((v) => v.name === preferred)) || englishVoices()[0];
}

/** English voices worth offering, best first, each once. */
export function englishVoices() {
  // iPhones can list a voice more than once, sometimes under slightly different
  // names; keep the first of any that would look the same in Settings.
  const seen = new Set();
  return allVoices()
    .filter((v) => score(v) >= 0)
    .sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name))
    .filter((v) => {
      const key = [voiceTitle(v), v.lang.replace('_', '-'), voiceQuality(v)].join('|').toLowerCase();
      return !seen.has(key) && seen.add(key);
    });
}

/** "Daniel (Enhanced)", "Eddy (English (United Kingdom))" → "Daniel", "Eddy". */
export const voiceTitle = (v) => v.name.replace(/\s*\(.*\)\s*$/, '');

/** "Premium", "Enhanced", "Natural" or "" for a standard voice. */
export function voiceQuality(v) {
  const id = v.name + ' ' + v.voiceURI;
  return /premium/i.test(id) ? 'Premium' : /enhanced/i.test(id) ? 'Enhanced' : /neural|natural/i.test(v.name) ? 'Natural' : '';
}

/** Calls back when the device's list of voices loads or changes (it often arrives late). */
export function onVoicesChanged(cb) {
  window.speechSynthesis?.addEventListener?.('voiceschanged', cb);
}

// Older app.js copies still in a phone's cache import this; keep it until they've expired.
export function prefetch() {}

const allVoices = () => window.speechSynthesis?.getVoices() ?? [];

// Apple's novelty voices and its robotic Eloquence ones, by name (all Chrome
// gives) or, for Eloquence, by Safari's voiceURI.
const NOVELTY = /eloquence|^(albert|bad news|bahh|bells|boing|bubbles|cellos|eddy|flo|fred|good news|grandma|grandpa|jester|junior|kathy|organ|ralph|reed|rocko|sandy|shelley|superstar|trinoids|whisper|wobble|zarvox)\b/i;

// Rank English voices: British first, then the higher-quality ones phones ship.
function score(v) {
  const lang = v.lang.replace('_', '-');
  if (!/^en/i.test(lang) || NOVELTY.test(v.voiceURI) || NOVELTY.test(v.name)) return -1;
  let s = /^en-GB/i.test(lang) ? 10 : 4;
  if (/enhanced|premium|neural|natural|online/i.test(v.name + ' ' + v.voiceURI)) s += 4;
  if (/google uk english/i.test(v.name)) s += 3;
  if (/\b(daniel|serena|kate|stephanie|arthur|martha|libby|sonia|ryan)\b/i.test(v.name)) s += 2;
  return s;
}
