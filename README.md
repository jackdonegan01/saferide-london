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

  A GitHub Actions job (`.github/workflows/refresh-data.yml`) runs it every Monday and commits the result if the Google map has changed. To refresh sooner, run it by hand from the repo's Actions tab, or locally: `python3 tools/build_data.py`.
- **`tools/build_streets.py`** builds `data/streets.json` from Geofabrik's Greater London OpenStreetMap extract: every street and path a bike may use, cut at junctions, with its shape, name, which way it can be ridden, and a cost per metre (a cycle track 1, quiet streets a little more, main roads up to 3.4; painted lanes and bus lanes bring a road's cost down). Footways are left out unless cycling is allowed on them, and so are bits that can't be reached without riding the wrong way down a one-way street. About 3 MB compressed. The same Actions job rebuilds it on the first Monday of each month; locally it needs `pip install osmium`.
- **`tools/build_places.py`** builds `data/places.json` from the same extract: London's neighbourhoods, stations, parks, attractions, schools, health services, cafés, pubs, restaurants, shops and every named street (one entry per stretch), each with a point, an icon type, how notable it is, and a "where is it" line (street, neighbourhood, postcode district). About 1.7 MB compressed; rebuilt with the street map.
- **`router.js`** runs Dijkstra in the browser. Each kind of infrastructure has a cost per metre: protected < pop-up < park < shared path < painted lane. Road hops cost their distance × a penalty, and the Safest / Balanced / Quickest setting changes that penalty.
- **`streets.js`** plans the road hops on the phone: A* over `streets.json` (downloaded the first time a search box is used, then kept for offline use), with the Safest / Balanced / Quickest setting deciding how much busy roads are avoided. It works out the turns from the shape of each junction: a turn is announced where three or more ways meet and the road doesn't simply bend, junctions a few metres apart read as one turn, and roundabouts as "take exit N".
- **`places.js`** searches `places.json` on the phone (downloaded when a search box is first used): every word typed must start a word in the place's name or "where" line, abbreviations match their long forms (St/Street/Saint, Rd/Road…), and results are ranked by match, how notable the place is and distance from the middle of the map. Postcodes and postcode districts are looked up on postcodes.io. `app.js` asks Photon only about house numbers (the phone knows the street, not the number), or when the list hasn't downloaded or finds nothing. Dropped pins are named on the phone too: a place within 30 m, else the street.
- **`directions.js`** gets the road hops from `streets.js`, falling back to the public OSRM bike server and then BRouter if the street map can't be used (not downloaded yet, or no way through). If a hop turns out much longer than its straight line (for example because of a river or a railway), the route is planned again. Stretches of a road hop that actually follow a mapped route, or an off-road path OSRM names (like "Regent's Canal towpath"), are labelled as that route or as a shared path instead of "road". This file also builds the turn-by-turn steps.
- **`app.js`** holds the MapLibre map (OpenFreeMap's "Liberty" style; in dark mode the same style recoloured as it loads, so parks, water, road types and buildings keep their own tones. The app follows the system setting live, or the choice in Settings), an optional satellite view (Esri's World Imagery under the routes and labels, switched on and off with its own Map/Satellite button above the map key's; it needs a free ArcGIS Location Platform key in `ESRI_KEY`, which can only load basemaps, and the button is hidden without one. The free tier is 2 million tiles a month and stops rather than charges, and the app falls back to the normal map if Esri stops serving tiles), place search, the route summary with an elevation profile (read from the free AWS "terrarium" terrain tiles, with Open-Meteo's elevation API as a backup) and live navigation. Navigation covers GPS following, off-route rerouting, voice prompts and screen wake lock; its Start button only shows on touch screens, so on a computer a route has Preview alone. A planned route shows which way it goes with a streak of light that runs along it from start to finish (not while riding, previewing, or with reduce motion on). **Preview** steps through the directions one turn at a time, flying the map to each turn with the stretch up to the next one outlined. **Settings > Send feedback** (also "Report a problem with this route" under the directions) emails the maker through Web3Forms, optionally with the route on screen and a reply address. It needs a free Web3Forms key in `FEEDBACK_KEY` (250 messages a month; the key can only email that one address, so it's fine in public code). Without a key, both links open a prefilled public GitHub issue instead.

- **`sw.js`** is a service worker for offline use. The app's files and route data come from the network when there's signal (checked with the server each time, so a new version arrives whole) and from a cache when there isn't. Map tiles are cached as they're viewed, so areas you've looked at still draw without signal. Once the street map and place list have downloaded, places can be found and routes planned without signal too (except postcodes and house numbers).
- **`voice.js`** speaks the directions with the device's own speech (the Web Speech API): the voice picked in Settings > Voice, where each English voice on the device can be heard first, or else its best British voice. Nothing leaves the phone and there's nothing to pay for. Spoken directions are off until turned on (Settings > Voice, or the speaker button during a ride). It asks for "ambient" audio, so directions play over music or podcasts without pausing them, and stay quiet with an iPhone on silent. iPhones only offer websites the voices they come with, not Enhanced or Premium ones downloaded later.

Route links can be shared: `?from=lon,lat&fromName=…&to=lon,lat&toName=…`

## Known limits

- Directions are inferred from hand-drawn map lines. The map doesn't record one-way restrictions or which side of the road a lane is on, so every line is treated as two-way.
- Search and routing run on the phone. The free public servers (Photon for search, OSRM and BRouter for road hops) are only asked about house numbers, or when the phone's data can't be used, so they see little traffic. Postcodes use postcodes.io (free, fair use).
- Parks are avoided automatically around dusk, using a rough monthly sunset table.
- "Avoid canals" spots towpaths by route name (Regent's Canal, Grand Union, Paddington Arm, Limehouse Cut, River Lea…), because the source map has no canal category. A towpath segment with no name won't be caught.
