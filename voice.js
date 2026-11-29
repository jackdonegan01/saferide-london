// Spoken directions, read by a voice on the device: the one picked in
// Settings > Voice, or else the best British voice it has.

let preferred = null; // a voice's name, or null for automatic

/** Call from a tap (Start): lets later announcements play without one. */
export function unlockAudio() {
  window.speechSynthesis?.speak(new SpeechSynthesisUtterance(''));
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

export function stop() {
  window.speechSynthesis?.cancel();
}

/** Use this voice for directions (by name), or null for the automatic choice. */
export function preferVoice(name) {
  preferred = name;
}

/** The voice directions will use. */
export function currentVoice() {
  return (preferred && allVoices().find((v) => v.name === preferred)) || englishVoices()[0];
}

/** English voices worth offering, best first. */
export function englishVoices() {
  return allVoices()
    .filter((v) => score(v) >= 0)
    .sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name));
}

/** Calls back when the device's list of voices loads or changes (it often arrives late). */
export function onVoicesChanged(cb) {
  window.speechSynthesis?.addEventListener?.('voiceschanged', cb);
}

// Older app.js copies still in a phone's cache import this; keep it until they've expired.
export function prefetch() {}

const allVoices = () => window.speechSynthesis?.getVoices() ?? [];

// Apple's novelty voices and its robotic Eloquence ones. Safari marks them in
// voiceURI; Chrome only gives the name.
const NOVELTY = /speech\.synthesis\.voice\.|eloquence|^(albert|bad news|bahh|bells|boing|bubbles|cellos|eddy|flo|fred|good news|grandma|grandpa|jester|junior|kathy|organ|ralph|reed|rocko|sandy|shelley|superstar|trinoids|whisper|wobble|zarvox)\b/i;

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
