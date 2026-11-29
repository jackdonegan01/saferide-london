// Spoken directions. Sentences are voiced by an Azure neural voice through our
// small Netlify function (netlify/functions/tts.mjs), fetched a few turns ahead
// so they play the moment they're needed. If that can't be reached, the best
// British voice the phone has reads them instead.

const TTS_URL = 'https://saferide-london.netlify.app/api/tts';
const FETCH_TIMEOUT = 5000;
const WAIT_FOR_CLIP = 1500; // how long a due announcement waits for its clip

const clips = new Map(); // spoken text -> Promise<object URL | null>
let player = null;       // one <audio>, unlocked by a tap and reused (iPhones only play sound a tap started)
let failures = 0;        // after a couple of network failures, stop trying Azure for this visit
let sayId = 0;

// A few samples of silence, played from the Start tap to unlock audio.
const SILENCE = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAACAgICA';

/** Call from a tap (Start): lets later announcements play without one. */
export function unlockAudio() {
  player ??= new Audio();
  player.src = SILENCE;
  player.play().catch(() => {});
  if (window.speechSynthesis) speechSynthesis.speak(new SpeechSynthesisUtterance(''));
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

const azureAvailable = () => failures < 2;

function clip(text) {
  if (!clips.has(text)) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT);
    clips.set(text, fetch(`${TTS_URL}?text=${encodeURIComponent(text)}`, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) {
          // Rate limits pass; anything else (not deployed, no key) means Azure isn't there.
          if (res.status !== 429) failures++;
          clips.delete(text);
          return null;
        }
        failures = 0;
        return URL.createObjectURL(await res.blob());
      })
      .catch(() => { failures++; clips.delete(text); return null; })
      .finally(() => clearTimeout(timer)));
  }
  return clips.get(text);
}

/** Fetch these sentences' audio in the background so they're ready when due. */
export function prefetch(texts) {
  if (!azureAvailable()) return;
  for (const t of texts) if (t) clip(spoken(t));
}

export async function say(text) {
  const words = spoken(text);
  const id = ++sayId;
  let url = null;
  if (azureAvailable()) {
    url = await Promise.race([clip(words), new Promise((r) => setTimeout(() => r(null), WAIT_FOR_CLIP))]);
  }
  if (id !== sayId) return; // something newer was said meanwhile
  stopPlaying();
  if (url && player) {
    player.src = url;
    try { await player.play(); return; } catch { /* fall through to the phone's voice */ }
  }
  sayWithPhone(words);
}

export function stop() {
  sayId++;
  stopPlaying();
}

function stopPlaying() {
  if (player && !player.paused) player.pause();
  window.speechSynthesis?.cancel();
}

// ---- the phone's own voices (fallback) ---------------------------------

// Rank British English voices, preferring the higher-quality ones phones ship.
function bestVoice() {
  const score = (v) => {
    const lang = v.lang.replace('_', '-');
    if (!/^en/i.test(lang)) return -1;
    let s = /^en-GB/i.test(lang) ? 10 : 4;
    if (/enhanced|premium|neural|natural|online/i.test(v.name)) s += 4;
    if (/google uk english/i.test(v.name)) s += 3;
    if (/\b(daniel|serena|kate|stephanie|arthur|martha|libby|sonia|ryan)\b/i.test(v.name)) s += 2;
    return s;
  };
  return (window.speechSynthesis?.getVoices() ?? [])
    .filter((v) => score(v) >= 0)
    .sort((a, b) => score(b) - score(a))[0];
}

function sayWithPhone(words) {
  if (!window.speechSynthesis) return;
  const u = new SpeechSynthesisUtterance(words);
  const voice = bestVoice();
  if (voice) u.voice = voice;
  u.lang = voice?.lang ?? 'en-GB';
  u.rate = 1.0;
  speechSynthesis.speak(u);
}
