// Spoken directions, read by the best British voice the device has.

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

export function say(text) {
  if (!window.speechSynthesis) return;
  speechSynthesis.cancel(); // newest instruction wins
  const u = new SpeechSynthesisUtterance(spoken(text));
  const voice = bestVoice();
  if (voice) u.voice = voice;
  u.lang = voice?.lang ?? 'en-GB';
  u.rate = 1.0;
  speechSynthesis.speak(u);
}

export function stop() {
  window.speechSynthesis?.cancel();
}

// Older app.js copies still in a phone's cache import this; keep it until they've expired.
export function prefetch() {}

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
