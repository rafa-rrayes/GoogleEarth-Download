# Mapper

**Turn any place on Google's 3D map into a textured GLB or FBX model.**

Mapper is a Chrome extension. Pick an area on a map, choose how much detail you want, and download a
model you can open in Blender, Unreal, Unity or anything else that reads glTF or FBX. Everything runs
in your browser, with your own Google Maps Platform key.

![Mapper with a square selection around the Colosseum](docs/screenshot.jpg)

## What it does

- **Pick an area** as a rotatable rectangle, a circle or a free polygon. Search by name, paste
  coordinates, or paste a Google Maps / Google Earth link.
- **Jump from Google Maps or Earth**: press the toolbar button (or `Alt+Shift+M`) while looking at a
  place there and Mapper opens on the same spot.
- **Choose the detail**, from the finest data Google has down to five levels coarser. Each step is
  roughly a quarter of the data.
- **Cut exactly at the outline**, optionally with a solid base so the result looks like a diorama block.
- **Preview in 3D** before downloading. The preview shows the exported file itself.
- **Export GLB or FBX** as one object or one object per tile, with the textures either combined onto
  a few 4K / 8K pages or kept as the originals.

Models are in metres, +Y up, north along −Z (+Y in Blender), with the lowest point resting at height 0.

## Install

1. Download `mapper-vX.Y.Z.zip` from the [latest release](https://github.com/rafa-rrayes/mapper/releases/latest) and unzip it.
   (Or build it yourself, see [Development](#development).)
2. Open `chrome://extensions`, switch on **Developer mode**, press **Load unpacked** and choose the
   unzipped folder.
3. Press the Mapper button in the toolbar.

Any Chromium browser from version 120 works.

## Google API key

Mapper reads [Photorealistic 3D Tiles](https://developers.google.com/maps/documentation/tile/3d-tiles)
through the Map Tiles API, using a key you provide:

1. Enable the [Map Tiles API](https://console.cloud.google.com/apis/library/tile.googleapis.com) in a
   Google Cloud project that has billing switched on.
2. Create a key under [Credentials](https://console.cloud.google.com/apis/credentials). Limiting it to
   the Map Tiles API is a good idea; leave website (HTTP referrer) restrictions off.
3. Paste it into Mapper the first time it opens.

The key is kept in the browser's extension storage and is only ever sent to `tile.googleapis.com`.
[Google's pricing](https://developers.google.com/maps/documentation/tile/usage-and-billing) applies to
what your key downloads; Mapper asks before starting a capture of more than 1,500 tiles.

## Terms of use for the data

Mapper is a tool; the 3D data belongs to Google and its imagery providers, and what you may do with it
is set by the [Google Maps Platform Terms of Service](https://cloud.google.com/maps-platform/terms) and
the [Map Tiles API policies](https://developers.google.com/maps/documentation/tile/policies), which
restrict things like caching, offline use and redistribution of tile content. Read them and make sure
your use is allowed before you capture or share anything. Keep the attribution Mapper shows next to
each capture wherever you display the model.

This project is not affiliated with or endorsed by Google.

## Privacy

There is no server and no analytics. The extension talks to:

| Host | Why |
| --- | --- |
| `tile.googleapis.com` | The 3D tiles, with your key |
| `nominatim.openstreetmap.org` | Place search (only what you type in the search box) |
| `server.arcgisonline.com`, `tile.openstreetmap.org` | The 2D basemap in the area picker |

## Development

Requires Node 22 or newer.

```sh
npm install
npm run build     # writes the loadable extension to ./extension
npm test          # runs the capture pipeline against a made-up tileset and validates the output
npm run package   # minified build, zipped as mapper.zip
```

Load `./extension` with **Load unpacked** and press the reload button on `chrome://extensions` after
each build. Pushing a `v*` tag builds the zip and attaches it to a GitHub release.

```
static/           manifest, page and stylesheet, copied into the build as they are
src/background.js toolbar button: opens Mapper, at the place the current Maps/Earth tab shows
src/app/          the page: map picker (Leaflet), 3D preview (three.js), settings and search
src/worker.js     web worker that does all the heavy work, off the page's thread
src/core/         the pipeline, with no browser UI in it:
  tileset.js        walks the 3D Tiles tree and picks the tiles for an area and detail level
  glb.js            reads a tile (Draco-compressed glTF) into plain triangles
  geo.js            WGS84 / ECEF maths and bounding-volume tests
  footprint.js      the selection outline as convex pieces
  process.js        moves geometry to a local frame, cuts it at the outline, builds the base
  atlas.js          packs per-tile textures onto a few large pages
  write-glb.js      binary glTF writer
  write-fbx.js      binary FBX 7.4 writer
  pipeline.js       ties the above together
test/smoke.mjs    end-to-end test of src/core in Node, checked with the Khronos glTF validator
```

The smoke test serves a small fake tileset shaped like Google's (nested tilesets, a session token,
Draco tiles in ECEF), so it needs no key and no network. `test/blender_check.py` optionally imports
the files it writes into Blender and prints what arrived.

For testing in the browser, `app.html?root=http://localhost:PORT/v1/3dtiles/root.json` points Mapper
at a local 3D Tiles server instead of Google's (local hosts only).

## Credits

Built with [three.js](https://threejs.org) (MIT), [Leaflet](https://leafletjs.com) (BSD-2-Clause) and
the [Draco](https://github.com/google/draco) decoder (Apache-2.0). Basemap imagery © Esri, Maxar,
Earthstar Geographics; street map © [OpenStreetMap](https://www.openstreetmap.org/copyright)
contributors; place search by [Nominatim](https://nominatim.org).

## License

[MIT](LICENSE)
