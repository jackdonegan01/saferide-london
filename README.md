# SafeRide London

A cycle navigation web app for London that routes along the protected and low-traffic routes in the [SafeCycleLDN map](https://www.google.com/maps/d/viewer?mid=1XlpvN9R-Wg7qZHyezO8y-eVlftr4e0WX), and uses roads only to bridge the gaps.

**Live:** https://jackdonegan01.github.io/saferide-london/ (GitHub Pages, redeployed on every push to `main`)

## Run it locally

```bash
python3 -m http.server 8173
```

Then open http://localhost:8173. Geolocation works on `localhost`. On a phone, use the live HTTPS link instead.

## How it works

- **`tools/build_data.py`** downloads the map's KML export and builds three files in `data/`:
  - `network.json`: a routing graph made from the safe-route lines. Nearby line ends are snapped together, crossings and T-junctions are joined, and "connector" edges are added. A connector is a short road hop between lines that don't touch.
  - `display.json`: every line, including planned and under-construction routes, used for drawing.
  - `ltn.json`: Low Traffic Neighbourhood polygons.

  Run it again to pick up changes to the Google map: `python3 tools/build_data.py`.
- **`router.js`** runs Dijkstra in the browser. Each kind of infrastructure has a cost per metre: protected < pop-up < park < shared path < painted lane. Road hops cost their distance × a penalty, and the Safest / Balanced / Quickest setting changes that penalty.
- **`directions.js`** gets real on-road geometry and street names for the road hops from the public OSRM bike server, falling back to BRouter. If a hop turns out much longer than its straight line (for example because of a river or a railway), the route is planned again. Stretches of a road hop that actually follow a mapped route, or an off-road path OSRM names (like "Regent's Canal towpath"), are labelled as that route or as a shared path instead of "road". This file also builds the turn-by-turn steps.
- **`app.js`** holds the MapLibre map (OpenFreeMap "Liberty" tiles, or "Fiord" when the device is in dark mode — the app follows the system setting live), Photon place search, the route summary with an elevation profile (read from the free AWS "terrarium" terrain tiles, with Open-Meteo's elevation API as a backup) and live navigation. Navigation covers GPS following, off-route rerouting, voice prompts and screen wake lock. **Preview** steps through the directions one turn at a time, flying the map to each turn with the stretch up to the next one outlined.

- **`voice.js`** speaks the directions. Sentences go to `netlify/functions/tts.mjs` (a Netlify function holding the Azure Speech key, voice `en-GB-SoniaNeural`, cached on Netlify's CDN) and are fetched a few turns ahead. If that can't be reached, the phone's best British voice reads them instead. To set it up, deploy this repo to a Netlify site named `saferide-london` and set `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION` in its environment.

Route links can be shared: `?from=lon,lat&fromName=…&to=lon,lat&toName=…`

## Known limits

- Directions are inferred from hand-drawn map lines. The map doesn't record one-way restrictions or which side of the road a lane is on, so every line is treated as two-way.
- Road hops use free public servers (OSRM demo, BRouter, Photon) that rate-limit. A real launch would need self-hosted routing.
- Parks are avoided automatically around dusk, using a rough monthly sunset table.
- "Avoid canals" spots towpaths by route name (Regent's Canal, Grand Union, Paddington Arm, Limehouse Cut, River Lea…), because the source map has no canal category. A towpath segment with no name won't be caught.
