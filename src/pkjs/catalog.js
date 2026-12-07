var OFFSETS = [-60, -45, -30, -15, 0, 15, 30, 45, 60];
var NOW = 4;
var MATCH_SLACK = 10 * 60;
var VIEW_ZOOM = 9;
var RV_ZOOM_CAP = 7;
var LIBRE_ZOOM_CAP = 9;
var TILE_SIZE = 256;

function sourceZoom(cap) {
  return Math.min(VIEW_ZOOM, cap);
}

function warmSet(cursor) {
  var out = [];
  var i;
  for (i = 0; i < OFFSETS.length; i++) {
    if (i !== cursor) {
      out.push(i);
    }
  }
  return out;
}

// Closest slots to the active cursor first (+15m, -15m, +30m, -30m, ...)
// so the user's next button press is almost always already cached.
function warmOrder(cursor) {
  var out = [];
  var d;
  for (d = 1; d < OFFSETS.length; d++) {
    if (cursor + d < OFFSETS.length) {
      out.push(cursor + d);
    }
    if (cursor - d >= 0) {
      out.push(cursor - d);
    }
  }
  return out;
}

function parseCatalog(json, lat, lon) {
  if (!json || !json.host || !json.radar) {
    throw new Error("catalog");
  }
  var past = json.radar.past || [];
  var nowcast = json.radar.nowcast || [];
  var frames = [];
  var i;
  for (i = 0; i < past.length; i++) {
    if (past[i] && typeof past[i].time === "number" && typeof past[i].path === "string") {
      frames.push({ time: past[i].time, path: past[i].path, kind: "past" });
    }
  }
  for (i = 0; i < nowcast.length; i++) {
    if (nowcast[i] && typeof nowcast[i].time === "number" && typeof nowcast[i].path === "string") {
      frames.push({ time: nowcast[i].time, path: nowcast[i].path, kind: "nowcast" });
    }
  }
  if (!frames.length) {
    throw new Error("catalog empty");
  }
  var origin = 0;
  for (i = 0; i < frames.length; i++) {
    if (frames[i].kind === "past" && frames[i].time > origin) {
      origin = frames[i].time;
    }
  }
  if (!origin) {
    throw new Error("no past");
  }
  return {
    host: String(json.host).replace(/\/$/, ""),
    lat: lat,
    lon: lon,
    origin: origin,
    frames: frames
  };
}

function poolForCursor(catalog, cursor) {
  var want = cursor <= NOW ? "past" : "nowcast";
  var pool = [];
  var i;
  for (i = 0; i < catalog.frames.length; i++) {
    if (catalog.frames[i].kind === want) {
      pool.push(catalog.frames[i]);
    }
  }
  return pool;
}

function nearestInPool(pool, target, origin) {
  if (!pool.length) {
    return null;
  }
  var best = pool[0];
  var bestAbs = Math.abs(best.time - target);
  var bestOrigin = Math.abs(best.time - origin);
  var i;
  for (i = 1; i < pool.length; i++) {
    var t = pool[i].time;
    var a = Math.abs(t - target);
    var o = Math.abs(t - origin);
    if (a < bestAbs || (a === bestAbs && o < bestOrigin)) {
      best = pool[i];
      bestAbs = a;
      bestOrigin = o;
    }
  }
  if (bestAbs > MATCH_SLACK) {
    return null;
  }
  return best;
}

function pickFrame(catalog, cursor) {
  if (cursor === NOW) {
    var i;
    for (i = 0; i < catalog.frames.length; i++) {
      if (catalog.frames[i].kind === "past" && catalog.frames[i].time === catalog.origin) {
        return catalog.frames[i];
      }
    }
    return null;
  }
  var target = catalog.origin + OFFSETS[cursor] * 60;
  return nearestInPool(poolForCursor(catalog, cursor), target, catalog.origin);
}

function pickRadarCandidates(rvCatalog, libreCatalog, cursor) {
  var list = [];
  if (cursor > NOW) {
    if (libreCatalog) {
      var nowcast = pickFrame(libreCatalog, cursor);
      if (nowcast) {
        list.push({
          cat: libreCatalog,
          frame: nowcast,
          zoom: sourceZoom(LIBRE_ZOOM_CAP),
          source: "libre"
        });
      }
    }
    if (rvCatalog) {
      var rvNowcast = pickFrame(rvCatalog, cursor);
      if (rvNowcast) {
        list.push({
          cat: rvCatalog,
          frame: rvNowcast,
          zoom: sourceZoom(RV_ZOOM_CAP),
          source: "rv"
        });
      }
    }
    return list;
  }
  if (rvCatalog) {
    var rv = pickFrame(rvCatalog, cursor);
    if (rv) {
      list.push({
        cat: rvCatalog,
        frame: rv,
        zoom: sourceZoom(RV_ZOOM_CAP),
        source: "rv"
      });
    }
  }
  if (libreCatalog) {
    var alt = pickFrame(libreCatalog, cursor);
    if (alt) {
      list.push({
        cat: libreCatalog,
        frame: alt,
        zoom: sourceZoom(LIBRE_ZOOM_CAP),
        source: "libre"
      });
    }
  }
  return list;
}

function pickRadar(rvCatalog, libreCatalog, cursor) {
  var list = pickRadarCandidates(rvCatalog, libreCatalog, cursor);
  return list.length ? list[0] : null;
}

function tileUrl(catalog, frame, zoom, size, lat, lon) {
  var z = zoom == null ? VIEW_ZOOM : zoom;
  var sz = size == null ? TILE_SIZE : size;
  var la = lat == null ? catalog.lat : lat;
  var lo = lon == null ? catalog.lon : lon;
  return (
    catalog.host +
    frame.path +
    "/" +
    sz +
    "/" +
    z +
    "/" +
    la.toFixed(4) +
    "/" +
    lo.toFixed(4) +
    "/2/1_0.png"
  );
}

function timelineSlots(catalog) {
  var slots = [];
  var i;
  for (i = 0; i < OFFSETS.length; i++) {
    var frame = pickFrame(catalog, i);
    slots.push({
      index: i,
      offsetMin: OFFSETS[i],
      frameTime: frame ? frame.time : null
    });
  }
  return slots;
}

module.exports = {
  OFFSETS: OFFSETS,
  NOW: NOW,
  MATCH_SLACK: MATCH_SLACK,
  VIEW_ZOOM: VIEW_ZOOM,
  RV_ZOOM_CAP: RV_ZOOM_CAP,
  LIBRE_ZOOM_CAP: LIBRE_ZOOM_CAP,
  TILE_SIZE: TILE_SIZE,
  sourceZoom: sourceZoom,
  parseCatalog: parseCatalog,
  pickFrame: pickFrame,
  pickRadar: pickRadar,
  pickRadarCandidates: pickRadarCandidates,
  warmSet: warmSet,
  warmOrder: warmOrder,
  tileUrl: tileUrl,
  timelineSlots: timelineSlots
};
