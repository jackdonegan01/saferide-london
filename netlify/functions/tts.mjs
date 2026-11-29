// Spoken directions in an Azure neural voice. The app can't hold the Azure key
// (the site and repo are public), so it asks this function instead:
//   GET /api/tts?text=Turn%20left%20onto%20C11  ->  audio/mpeg
// Needs AZURE_SPEECH_KEY and AZURE_SPEECH_REGION in the Netlify site's environment.
// Each phrase is cached on Netlify's CDN, so a phrase is only synthesised once.

const VOICE = 'en-GB-SoniaNeural';
const MAX_CHARS = 200;
const ALLOWED_ORIGINS = [
  'https://jackdonegan01.github.io',
  'https://saferide-london.netlify.app',
  'http://localhost:8173',
];

const escapeXml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

export default async (req) => {
  const origin = req.headers.get('origin') ?? '';
  const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0], Vary: 'Origin' };
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  // Only the app's own pages may use it (keeps casual reuse off the Azure quota).
  if (!ALLOWED_ORIGINS.includes(origin)) return new Response('Forbidden', { status: 403, headers: cors });

  const text = (new URL(req.url).searchParams.get('text') ?? '').trim();
  if (!text || text.length > MAX_CHARS) return new Response('Bad text', { status: 400, headers: cors });

  const key = process.env.AZURE_SPEECH_KEY;
  const region = process.env.AZURE_SPEECH_REGION;
  if (!key || !region) return new Response('Not configured', { status: 503, headers: cors });

  const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-GB">` +
    `<voice name="${VOICE}"><prosody rate="+5%">${escapeXml(text)}</prosody></voice></speak>`;
  const res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': key,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
      'User-Agent': 'saferide-london',
    },
    body: ssml,
  });
  if (!res.ok) return new Response(`Azure ${res.status}`, { status: res.status === 429 ? 429 : 502, headers: cors });

  return new Response(res.body, {
    headers: {
      ...cors,
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Netlify-CDN-Cache-Control': 'public, durable, max-age=31536000, immutable',
    },
  });
};

export const config = { path: '/api/tts' };
