var catalog = require("./catalog");
var location = require("./location");
var png = require("./png");
var keys = require("message_keys");

// Lazy-load @rebble/clay (300 KB) only when the user actually opens Settings.
var _clay = null;
function getClay() {
  if (!_clay) {
    var Clay = require("@rebble/clay");
    var clayConfig = require("./config");
    _clay = new Clay(clayConfig, null, { autoHandleEvents: false });
  }
  return _clay;
}

var RADAR_PX = 200;
var CHUNK = 4000;
var MAX_PREFETCH_CONCURRENCY = 4;
var CATALOG_TTL_MS = 10 * 60 * 1000;
var RADAR_CACHE_TTL_MS = 4 * 60 * 1000;
var MAP_CACHE_KEY = "rainradar-map-v2";
var GPS_CACHE_KEY = "rainradar-gps-v1";
var RADAR_CACHE_KEY = "rainradar-slots-v1";
var MAP_CACHE_LIMIT = 3;
var RETRY_DELAYS = [80, 180, 400, 700, 1100, 1500];
var LIBRE = "https://api.librewxr.net/public/weather-maps.json";
var RAINVIEWER = "https://api.rainviewer.com/public/weather-maps.json";

var state = {
  sessionId: 0,
  readySent: false,
  view: { lat: location.DEFAULT_LAT, lon: location.DEFAULT_LON, zoom: catalog.VIEW_ZOOM },
  locMode: "gps",
  locReady: false,
  rvCatalog: null,
  libreCatalog: null,
  rvDone: false,
  libreDone: false,
  catalogAt: 0,
  catalogRetryTimer: null,
  cachedOrigin: 0,
  mapPng: null,
  mapKey: null,
  mapSentKey: null,
  mapFetchingKey: null,
  slotCache: {},
  deliveredSlots: {},
  slotMeta: {},
  fetchingSlots: {},
  inflight: 0,
  want: { cursor: catalog.NOW, gen: 1 },
  txHi: [],
  txLo: [],
  txBusy: false,
  warmQ: [],
  warmActive: 0
};

// Pure-JS base64 for localStorage portability across all PebbleKit JS runtimes.
var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function u8ToB64(u8) {
  var out = [];
  var i;
  for (i = 0; i < u8.length; i += 3) {
    var a = u8[i];
    var b = i + 1 < u8.length ? u8[i + 1] : 0;
    var c = i + 2 < u8.length ? u8[i + 2] : 0;
    var n = (a << 16) | (b << 8) | c;
    out.push(
      B64[(n >> 18) & 63],
      B64[(n >> 12) & 63],
      i + 1 < u8.length ? B64[(n >> 6) & 63] : "=",
      i + 2 < u8.length ? B64[n & 63] : "="
    );
  }
  return out.join("");
}

function b64ToU8(str) {
  var clean = String(str || "").replace(/[^A-Za-z0-9+/=]/g, "");
  var len = clean.length;
  if (!len || len % 4 !== 0) {
    return null;
  }
  var pad = clean.charAt(len - 1) === "=" ? (clean.charAt(len - 2) === "=" ? 2 : 1) : 0;
  var out = new Uint8Array((len / 4) * 3 - pad);
  var p = 0;
  var i;
  for (i = 0; i < len; i += 4) {
    var a = B64.indexOf(clean.charAt(i));
    var b = B64.indexOf(clean.charAt(i + 1));
    var c = clean.charAt(i + 2) === "=" ? 0 : B64.indexOf(clean.charAt(i + 2));
    var d = clean.charAt(i + 3) === "=" ? 0 : B64.indexOf(clean.charAt(i + 3));
    if (a < 0 || b < 0 || c < 0 || d < 0) {
      return null;
    }
    var n = (a << 18) | (b << 12) | (c << 6) | d;
    if (p < out.length) out[p++] = (n >> 16) & 255;
    if (p < out.length) out[p++] = (n >> 8) & 255;
    if (p < out.length) out[p++] = n & 255;
  }
  return out;
}

function getStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch (e) {
    return null;
  }
}

function coordKey(lat, lon) {
  return lat.toFixed(3) + ":" + lon.toFixed(3) + ":z" + catalog.VIEW_ZOOM + ":" + RADAR_PX;
}

function loadCachedMap(key) {
  var st = getStorage();
  if (!st || !st.getItem) {
    return null;
  }
  try {
    var list = JSON.parse(st.getItem(MAP_CACHE_KEY) || "[]");
    var i;
    for (i = 0; i < list.length; i++) {
      if (list[i] && list[i].key === key && list[i].b64) {
        var bytes = b64ToU8(list[i].b64);
        if (bytes && bytes.length > 64 && bytes[0] === 0x89 && bytes[1] === 0x50) {
          return bytes;
        }
      }
    }
  } catch (e) {}
  return null;
}

function saveCachedMap(key, bytes) {
  var st = getStorage();
  if (!st || !st.setItem || !bytes || bytes.length > 35000) {
    return;
  }
  try {
    var list = JSON.parse(st.getItem(MAP_CACHE_KEY) || "[]");
    if (!Array.isArray(list)) {
      list = [];
    }
    var next = [{ key: key, b64: u8ToB64(bytes) }];
    var i;
    for (i = 0; i < list.length && next.length < MAP_CACHE_LIMIT; i++) {
      if (list[i] && list[i].key !== key) {
        next.push(list[i]);
      }
    }
    st.setItem(MAP_CACHE_KEY, JSON.stringify(next));
  } catch (e) {}
}

function loadCachedGps() {
  var st = getStorage();
  if (!st || !st.getItem) {
    return null;
  }
  try {
    var obj = JSON.parse(st.getItem(GPS_CACHE_KEY) || "null");
    if (
      obj &&
      isFinite(obj.lat) &&
      isFinite(obj.lon) &&
      obj.ts &&
      Date.now() - obj.ts < 24 * 60 * 60 * 1000
    ) {
      return obj;
    }
  } catch (e) {}
  return null;
}

function saveCachedGps(lat, lon) {
  var st = getStorage();
  if (!st || !st.setItem) {
    return;
  }
  try {
    st.setItem(GPS_CACHE_KEY, JSON.stringify({ lat: lat, lon: lon, ts: Date.now() }));
  } catch (e) {}
}

function loadCachedRadar(key) {
  var st = getStorage();
  if (!st || !st.getItem) {
    return null;
  }
  try {
    var obj = JSON.parse(st.getItem(RADAR_CACHE_KEY) || "null");
    if (
      !obj ||
      obj.key !== key ||
      !obj.origin ||
      !obj.ts ||
      Date.now() - obj.ts > RADAR_CACHE_TTL_MS ||
      !obj.slots
    ) {
      return null;
    }
    return obj;
  } catch (e) {
    return null;
  }
}

function saveCachedRadar(key, origin, slotMeta) {
  var st = getStorage();
  if (!st || !st.setItem || !origin) {
    return;
  }
  try {
    var out = {};
    var k;
    for (k in slotMeta) {
      var s = slotMeta[k];
      if (s && s.rle && s.rle.length <= 8000) {
        out[k] = {
          frameTime: s.frameTime,
          rainPx: s.rainPx,
          rle: s.rle.length ? u8ToB64(s.rle) : ""
        };
      }
    }
    st.setItem(
      RADAR_CACHE_KEY,
      JSON.stringify({ key: key, origin: origin, ts: Date.now(), slots: out })
    );
  } catch (e) {}
}

function bufOf(buf) {
  if (buf instanceof Uint8Array) {
    return buf;
  }
  return new Uint8Array(buf);
}

function toArray(u8, start, end) {
  var a = new Array(end - start);
  var i;
  for (i = start; i < end; i++) {
    a[i - start] = u8[i];
  }
  return a;
}

// Serialized, retrying AppMessage transport queue.
// Pebble BLE only permits one in-flight AppMessage at a time.
function pumpTx() {
  if (state.txBusy) {
    return;
  }
  var job = state.txHi.length ? state.txHi.shift() : state.txLo.shift();
  if (!job) {
    return;
  }
  if (job.isLive && !job.isLive()) {
    if (job.done) {
      job.done(false);
    }
    pumpTx();
    return;
  }
  state.txBusy = true;
  job.run(function (ok) {
    state.txBusy = false;
    if (job.done) {
      job.done(ok);
    }
    pumpTx();
  });
}

function enqueueTx(run, opts) {
  opts = opts || {};
  var job = {
    run: run,
    isLive: opts.isLive || null,
    done: opts.done || null
  };
  if (opts.high) {
    state.txHi.push(job);
  } else {
    state.txLo.push(job);
  }
  pumpTx();
}

function sendOneMessage(dict, isLive, done) {
  var attempt = 0;
  function trySend() {
    if (isLive && !isLive()) {
      done(false);
      return;
    }
    if (!state.readySent && dict[keys.JSReady] === undefined) {
      dict[keys.JSReady] = 1;
    }
    Pebble.sendAppMessage(
      dict,
      function () {
        state.readySent = true;
        done(true);
      },
      function () {
        if (attempt >= RETRY_DELAYS.length || (isLive && !isLive())) {
          done(false);
          return;
        }
        var wait = RETRY_DELAYS[attempt++];
        setTimeout(trySend, wait);
      }
    );
  }
  trySend();
}

function queueMessage(dict, opts) {
  opts = opts || {};
  enqueueTx(
    function (done) {
      sendOneMessage(dict, opts.isLive, done);
    },
    opts
  );
}

function activeOrigin() {
  if (state.rvCatalog) {
    return state.rvCatalog.origin;
  }
  if (state.libreCatalog) {
    return state.libreCatalog.origin;
  }
  return 0;
}

function hasAnyNowcast() {
  var s;
  for (s = catalog.NOW + 1; s < catalog.OFFSETS.length; s++) {
    if (catalog.pickRadar(state.rvCatalog, state.libreCatalog, s)) {
      return 1;
    }
  }
  return 0;
}

function queueBlob(bytes, meta, opts) {
  opts = opts || {};
  var total = bytes ? bytes.length : 0;
  enqueueTx(
    function (done) {
      var isLive = opts.isLive;
      if (isLive && !isLive()) {
        done(false);
        return;
      }
      // Fast path 1: 0-byte dry frame -> single compact AppMessage.
      if (total === 0) {
        var dry = {};
        dry[keys.SessionId] = meta.sessionId;
        dry[keys.RequestId] = meta.gen;
        dry[keys.Slot] = meta.cursor;
        dry[keys.FrameTime] = meta.frameTime;
        dry[keys.RainPx] = 0;
        dry[keys.DataLength] = 0;
        dry[keys.Complete] = 1;
        if (meta.origin) {
          dry[keys.Origin] = meta.origin;
        }
        sendOneMessage(dry, isLive, done);
        return;
      }
      // Fast path 2: fits in one chunk -> DataLength + DataChunk + Complete in ONE message!
      if (total <= CHUNK) {
        var single = {};
        single[keys.SessionId] = meta.sessionId;
        single[keys.RequestId] = meta.gen;
        single[keys.DataLength] = total;
        single[keys.Index] = 0;
        single[keys.ChunkSize] = total;
        single[keys.DataChunk] = toArray(bytes, 0, total);
        single[keys.Complete] = 1;
        if (meta.isMap) {
          single[keys.IsMap] = 1;
        } else {
          single[keys.Slot] = meta.cursor;
          single[keys.FrameTime] = meta.frameTime;
          single[keys.RainPx] = meta.rainPx || 0;
          if (meta.origin) {
            single[keys.Origin] = meta.origin;
          }
        }
        sendOneMessage(single, isLive, done);
        return;
      }
      // Multi-chunk transfer: combine DataLength with chunk 0, and Complete with final chunk.
      var offset = 0;
      function sendNextChunk() {
        if (isLive && !isLive()) {
          done(false);
          return;
        }
        var take = Math.min(CHUNK, total - offset);
        var isFirst = offset === 0;
        var isLast = offset + take >= total;
        var msg = {};
        msg[keys.SessionId] = meta.sessionId;
        msg[keys.RequestId] = meta.gen;
        msg[keys.Index] = offset;
        msg[keys.ChunkSize] = take;
        msg[keys.DataChunk] = toArray(bytes, offset, offset + take);
        if (meta.isMap) {
          msg[keys.IsMap] = 1;
        } else {
          msg[keys.Slot] = meta.cursor;
        }
        if (isFirst) {
          msg[keys.DataLength] = total;
          if (!meta.isMap && meta.origin) {
            msg[keys.Origin] = meta.origin;
          }
        }
        if (isLast) {
          msg[keys.Complete] = 1;
          if (!meta.isMap) {
            msg[keys.FrameTime] = meta.frameTime;
            msg[keys.RainPx] = meta.rainPx || 0;
          }
        }
        sendOneMessage(msg, isLive, function (ok) {
          if (!ok) {
            done(false);
            return;
          }
          offset += take;
          if (isLast) {
            done(true);
          } else {
            sendNextChunk();
          }
        });
      }
      sendNextChunk();
    },
    opts
  );
}

function xhr(url, type, done, osm) {
  var req = new XMLHttpRequest();
  req.open("GET", url, true);
  req.responseType = type;
  req.timeout = osm ? 6000 : 10000;
  if (osm) {
    try {
      req.setRequestHeader("Accept", "image/png,image/*,*/*;q=0.8");
      req.setRequestHeader("Referer", "https://www.openstreetmap.org/");
    } catch (e) {}
  }
  try {
    req.setRequestHeader(
      "User-Agent",
      "Rainradar/1.0 (https://github.com/Portavion/pebble-rain-radar)"
    );
  } catch (e) {}
  var finished = false;
  function finish(err, res) {
    if (finished) {
      return;
    }
    finished = true;
    done(err, res);
  }
  req.onload = function () {
    if (req.status >= 200 && req.status < 300) {
      finish(null, req.response);
    } else {
      var err = new Error("http " + req.status);
      err.status = req.status;
      finish(err);
    }
  };
  req.onerror = function () {
    finish(new Error("net"));
  };
  req.ontimeout = function () {
    finish(new Error("timeout"));
  };
  try {
    req.send();
  } catch (e) {
    finish(e);
  }
}

function shouldRetryHttp(err) {
  if (!err) {
    return false;
  }
  if (!err.status) {
    return true;
  }
  return err.status === 408 || err.status === 429 || err.status >= 500;
}

function xhrRetry(url, type, done, opts) {
  opts = opts || {};
  var retries = opts.retries == null ? 2 : opts.retries;
  var attempt = 0;
  function go() {
    if (opts.isLive && !opts.isLive()) {
      done(new Error("cancelled"));
      return;
    }
    xhr(
      url,
      type,
      function (err, res) {
        if (!err) {
          done(null, res);
          return;
        }
        if (attempt < retries && shouldRetryHttp(err) && (!opts.isLive || opts.isLive())) {
          var delay = attempt === 0 ? 350 : 900;
          attempt++;
          setTimeout(go, delay);
          return;
        }
        done(err);
      },
      opts.osm
    );
  }
  go();
}

function jsonGet(url, done, opts) {
  xhrRetry(
    url,
    "text",
    function (err, text) {
      if (err) {
        done(err);
        return;
      }
      try {
        done(null, JSON.parse(text));
      } catch (e) {
        done(e);
      }
    },
    opts
  );
}

function mapTileUrl(host, t) {
  if (host === "fr") {
    return "https://a.tile.openstreetmap.fr/osmfr/" + t.z + "/" + t.x + "/" + t.y + ".png";
  }
  if (host === "de") {
    return "https://tile.openstreetmap.de/" + t.z + "/" + t.x + "/" + t.y + ".png";
  }
  return "https://tile.openstreetmap.org/" + t.z + "/" + t.x + "/" + t.y + ".png";
}

// Esri World_Street_Map export at native 200x200 watch resolution.
function esriStreetUrl(view) {
  var n = 256 * (1 << view.z);
  var R = 20037508.342789244;
  var xmin = (view.left / n) * (2 * R) - R;
  var xmax = ((view.left + view.size) / n) * (2 * R) - R;
  var ymax = R - (view.top / n) * (2 * R);
  var ymin = R - ((view.top + view.size) / n) * (2 * R);
  return (
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/export?bbox=" +
    xmin +
    "," +
    ymin +
    "," +
    xmax +
    "," +
    ymax +
    "&bboxSR=3857&imageSR=3857&size=" +
    view.size +
    "," +
    view.size +
    "&format=png&transparent=false&f=image"
  );
}

function fetchOsmMap(view, isLive, done) {
  var assembled = png.solidRgba(view.size, 0xaa, 0xaa, 0xaa);
  var hosts = ["de", "fr", "osm"];
  var remaining = view.tiles.length;
  var succeeded = 0;
  var i;
  if (!remaining) {
    done(new Error("map"));
    return;
  }
  function tileDone() {
    remaining--;
    if (remaining > 0) {
      return;
    }
    if (succeeded === 0) {
      done(new Error("osm"));
      return;
    }
    png.styleMap(assembled);
    done(null, png.mapToPebble4BitPng(assembled, view.size, RADAR_PX, RADAR_PX));
  }
  function fetchTile(tile) {
    var hi = 0;
    function got(err, buf) {
      if (isLive && !isLive()) {
        tileDone();
        return;
      }
      if (err && hi + 1 < hosts.length) {
        hi++;
        xhrRetry(mapTileUrl(hosts[hi], tile), "arraybuffer", got, {
          osm: true,
          retries: 0,
          isLive: isLive
        });
        return;
      }
      if (!err && buf) {
        try {
          var decoded = png.readPng(bufOf(buf));
          png.blitTile(assembled, view, tile, decoded.rgba, decoded.width);
          succeeded++;
        } catch (e) {}
      }
      tileDone();
    }
    xhrRetry(mapTileUrl(hosts[0], tile), "arraybuffer", got, {
      osm: true,
      retries: 0,
      isLive: isLive
    });
  }
  for (i = 0; i < view.tiles.length; i++) {
    fetchTile(view.tiles[i]);
  }
}

function sendMapIfNeeded(sessionId) {
  var key = coordKey(state.view.lat, state.view.lon);
  if (state.mapSentKey === key && state.mapPng) {
    return;
  }
  function deliver(mapBytes) {
    if (sessionId !== state.sessionId) {
      return;
    }
    state.mapPng = mapBytes;
    state.mapKey = key;
    if (state.mapSentKey === key) {
      return;
    }
    state.mapSentKey = key;
    queueBlob(
      mapBytes,
      { sessionId: sessionId, gen: 0, isMap: true },
      {
        high: true,
        isLive: function () {
          return sessionId === state.sessionId;
        },
        done: function (ok) {
          if (!ok && state.mapSentKey === key) {
            state.mapSentKey = null;
          }
        }
      }
    );
  }
  if (state.mapKey === key && state.mapPng) {
    deliver(state.mapPng);
    return;
  }
  var cached = loadCachedMap(key);
  if (cached) {
    deliver(cached);
    return;
  }
  if (state.mapFetchingKey === key) {
    return;
  }
  state.mapFetchingKey = key;
  var isLive = function () {
    return sessionId === state.sessionId;
  };
  var view = png.mapView(state.view.lat, state.view.lon, state.view.zoom, RADAR_PX);
  xhrRetry(
    esriStreetUrl(view),
    "arraybuffer",
    function (err, buf) {
      if (!isLive()) {
        if (state.mapFetchingKey === key) {
          state.mapFetchingKey = null;
        }
        return;
      }
      if (!err && buf) {
        try {
          var decoded = png.readPng(bufOf(buf));
          if (decoded.width === view.size && decoded.height === view.size) {
            png.styleMap(decoded.rgba);
            var out = png.mapToPebble4BitPng(decoded.rgba, view.size, RADAR_PX, RADAR_PX);
            state.mapFetchingKey = null;
            saveCachedMap(key, out);
            deliver(out);
            return;
          }
        } catch (e) {}
      }
      fetchOsmMap(view, isLive, function (osmErr, osmBytes) {
        if (state.mapFetchingKey === key) {
          state.mapFetchingKey = null;
        }
        if (!isLive() || osmErr || !osmBytes) {
          return;
        }
        saveCachedMap(key, osmBytes);
        deliver(osmBytes);
      });
    },
    { retries: 1, isLive: isLive }
  );
}

function sendHello(sessionId) {
  var origin = activeOrigin();
  if (!origin) {
    return;
  }
  var hello = {};
  hello[keys.SessionId] = sessionId;
  hello[keys.Status] = 0;
  hello[keys.Origin] = origin;
  hello[keys.HasNowcast] = hasAnyNowcast();
  queueMessage(hello, {
    high: true,
    isLive: function () {
      return sessionId === state.sessionId;
    }
  });
}

function sendStatus(code, sessionId, cursor, gen) {
  var msg = {};
  msg[keys.SessionId] = sessionId;
  msg[keys.Status] = code;
  if (cursor != null) {
    msg[keys.Slot] = cursor;
  }
  if (gen != null) {
    msg[keys.RequestId] = gen;
  }
  queueMessage(msg, {
    high: true,
    isLive: function () {
      return sessionId === state.sessionId;
    }
  });
}

function slotCacheKey(cand) {
  return (
    cand.source +
    ":" +
    cand.frame.time +
    ":" +
    state.view.lat.toFixed(3) +
    ":" +
    state.view.lon.toFixed(3)
  );
}

function fetchRadarCandidates(candidates, sessionId, done) {
  var idx = 0;
  var isLive = function () {
    return sessionId === state.sessionId;
  };
  function tryNext() {
    if (!isLive()) {
      done(new Error("cancelled"));
      return;
    }
    if (idx >= candidates.length) {
      done(new Error("gap"));
      return;
    }
    var cand = candidates[idx++];
    var ckey = slotCacheKey(cand);
    if (state.slotCache[ckey]) {
      done(null, { cand: cand, encoded: state.slotCache[ckey] });
      return;
    }
    var url = catalog.tileUrl(
      cand.cat,
      cand.frame,
      cand.zoom,
      catalog.TILE_SIZE,
      state.view.lat,
      state.view.lon
    );
    xhrRetry(
      url,
      "arraybuffer",
      function (err, buf) {
        if (!isLive()) {
          done(new Error("cancelled"));
          return;
        }
        if (!err && buf) {
          try {
            var radar = png.readPng(bufOf(buf));
            var encoded = png.radarToRainRle(
              radar,
              RADAR_PX,
              RADAR_PX,
              cand.zoom,
              state.view.zoom,
              RADAR_PX
            );
            state.slotCache[ckey] = encoded;
            done(null, { cand: cand, encoded: encoded });
            return;
          } catch (e) {}
        }
        tryNext();
      },
      { retries: 2, isLive: isLive }
    );
  }
  tryNext();
}

function deliverSlot(cursor, sessionId, high, done) {
  if (sessionId !== state.sessionId || !state.locReady) {
    if (done) done();
    return;
  }
  var candidates = catalog.pickRadarCandidates(state.rvCatalog, state.libreCatalog, cursor);
  var catalogsPending = !state.rvDone || !state.libreDone;
  if (!candidates.length) {
    // Wait for the other catalog if it is still in flight; only send gap once both settled.
    if (!catalogsPending) {
      var gapGen = state.want && state.want.cursor === cursor ? state.inflight : 0;
      sendStatus(3, sessionId, cursor, gapGen);
    }
    if (done) done();
    return;
  }
  if (!high && state.deliveredSlots[cursor]) {
    if (done) done();
    return;
  }
  if (state.fetchingSlots[cursor]) {
    if (done) done();
    return;
  }
  state.fetchingSlots[cursor] = true;
  fetchRadarCandidates(candidates, sessionId, function (err, res) {
    delete state.fetchingSlots[cursor];
    if (sessionId !== state.sessionId) {
      if (done) done();
      return;
    }
    var isWanted = state.want && state.want.cursor === cursor;
    var gen = isWanted ? state.inflight : 0;
    if (err || !res) {
      if (!state.rvDone || !state.libreDone) {
        if (done) done();
        return;
      }
      sendStatus(3, sessionId, cursor, gen);
      if (done) done();
      return;
    }
    var origin = activeOrigin();
    var meta = {
      sessionId: sessionId,
      cursor: cursor,
      gen: gen,
      frameTime: res.cand.frame.time,
      rainPx: res.encoded.rainPx,
      origin: origin
    };
    state.slotMeta[cursor] = {
      frameTime: res.cand.frame.time,
      rainPx: res.encoded.rainPx,
      rle: res.encoded.rle
    };
    if (origin) {
      saveCachedRadar(coordKey(state.view.lat, state.view.lon), origin, state.slotMeta);
    }
    queueBlob(res.encoded.rle, meta, {
      high: high || isWanted,
      isLive: function () {
        return sessionId === state.sessionId;
      },
      done: function (ok) {
        if (ok && sessionId === state.sessionId) {
          state.deliveredSlots[cursor] = true;
        }
      }
    });
    if (done) done();
  });
}

function pumpWarm(sessionId) {
  while (
    sessionId === state.sessionId &&
    state.warmActive < MAX_PREFETCH_CONCURRENCY &&
    state.warmQ.length > 0
  ) {
    var cursor = state.warmQ.shift();
    if (state.deliveredSlots[cursor] || state.fetchingSlots[cursor]) {
      continue;
    }
    state.warmActive++;
    (function (slot) {
      deliverSlot(slot, sessionId, false, function () {
        state.warmActive--;
        pumpWarm(sessionId);
      });
    })(cursor);
  }
}

function scheduleWarm(cursor, sessionId) {
  var order = catalog.warmOrder(cursor);
  var next = [];
  var i;
  for (i = 0; i < order.length; i++) {
    if (!state.deliveredSlots[order[i]] && !state.fetchingSlots[order[i]]) {
      next.push(order[i]);
    }
  }
  state.warmQ = next;
  pumpWarm(sessionId);
}

function hasAnyCatalog() {
  return Boolean(state.rvCatalog || state.libreCatalog);
}

function maybeKickWork(sessionId) {
  if (sessionId !== state.sessionId || !state.locReady) {
    return;
  }
  sendMapIfNeeded(sessionId);
  if (!hasAnyCatalog()) {
    return;
  }
  var cursor = state.want ? state.want.cursor : catalog.NOW;
  if (!state.deliveredSlots[cursor]) {
    deliverSlot(cursor, sessionId, true, function () {
      scheduleWarm(cursor, sessionId);
    });
  } else {
    scheduleWarm(cursor, sessionId);
  }
}

function loadCatalogs(sessionId) {
  state.rvCatalog = null;
  state.libreCatalog = null;
  state.rvDone = false;
  state.libreDone = false;
  if (state.catalogRetryTimer) {
    clearTimeout(state.catalogRetryTimer);
    state.catalogRetryTimer = null;
  }
  var isLive = function () {
    return sessionId === state.sessionId;
  };
  var announced = false;

  function onCatalogProgress() {
    if (!isLive()) {
      return;
    }
    if (hasAnyCatalog()) {
      state.catalogAt = Date.now();
      var liveOrigin = activeOrigin();
      // If we fast-booted from a localStorage radar snapshot and a newer scan is out,
      // clear deliveredSlots so the fresh scan smoothly replaces the snapshot.
      if (state.cachedOrigin && liveOrigin && liveOrigin !== state.cachedOrigin) {
        state.cachedOrigin = 0;
        state.deliveredSlots = {};
        state.slotMeta = {};
      }
      if (!announced) {
        announced = true;
      }
      maybeKickWork(sessionId);
      return;
    }
    if (state.rvDone && state.libreDone) {
      sendStatus(2, sessionId, state.want ? state.want.cursor : catalog.NOW, state.inflight);
      // Automatic one-shot recovery retry if both APIs had a transient blip.
      if (!state.catalogRetryTimer) {
        state.catalogRetryTimer = setTimeout(function () {
          state.catalogRetryTimer = null;
          if (isLive() && !hasAnyCatalog()) {
            loadCatalogs(sessionId);
          }
        }, 3500);
      }
    }
  }

  jsonGet(
    RAINVIEWER,
    function (err, json) {
      if (!isLive()) {
        return;
      }
      state.rvDone = true;
      if (!err && json) {
        try {
          state.rvCatalog = catalog.parseCatalog(json, state.view.lat, state.view.lon);
        } catch (e) {}
      }
      onCatalogProgress();
    },
    { retries: 2, isLive: isLive }
  );

  jsonGet(
    LIBRE,
    function (err, json) {
      if (!isLive()) {
        return;
      }
      state.libreDone = true;
      if (!err && json) {
        try {
          state.libreCatalog = catalog.parseCatalog(json, state.view.lat, state.view.lon);
        } catch (e) {}
      }
      onCatalogProgress();
    },
    { retries: 2, isLive: isLive }
  );
}

function applySaved() {
  var saved = location.fromStorage(getStorage());
  state.locMode = saved.mode;
  state.view.lat = saved.lat;
  state.view.lon = saved.lon;
  if (state.locMode === "gps") {
    var cached = loadCachedGps();
    if (cached) {
      state.view.lat = cached.lat;
      state.view.lon = cached.lon;
    }
  }
}

function movedFar(lat1, lon1, lat2, lon2) {
  return Math.abs(lat1 - lat2) > 0.01 || Math.abs(lon1 - lon2) > 0.015;
}

function locate(sessionId, maxWaitMs, done) {
  if (state.locMode === "fixed" || typeof navigator === "undefined" || !navigator.geolocation) {
    done();
    return;
  }
  var settled = false;
  var initialLat = state.view.lat;
  var initialLon = state.view.lon;
  function finish() {
    if (settled) {
      return;
    }
    settled = true;
    done();
  }
  var waitMs = maxWaitMs == null ? 1500 : maxWaitMs;
  if (waitMs <= 0) {
    finish();
  }
  var guard = waitMs > 0 ? setTimeout(finish, waitMs + 200) : null;
  try {
    navigator.geolocation.getCurrentPosition(
      function (pos) {
        if (guard) clearTimeout(guard);
        if (sessionId !== state.sessionId) {
          return;
        }
        var lat = pos.coords.latitude;
        var lon = pos.coords.longitude;
        if (isFinite(lat) && isFinite(lon)) {
          saveCachedGps(lat, lon);
          if (!settled) {
            state.view.lat = lat;
            state.view.lon = lon;
            finish();
          } else if (movedFar(initialLat, initialLon, lat, lon)) {
            // Fresh GPS arrived after fast-start and moved >1km: smoothly recenter!
            state.view.lat = lat;
            state.view.lon = lon;
            startSession(true, false);
          }
        } else {
          finish();
        }
      },
      function () {
        if (guard) clearTimeout(guard);
        finish();
      },
      { timeout: waitMs > 0 ? waitMs : 2500, maximumAge: 300000 }
    );
  } catch (e) {
    if (guard) clearTimeout(guard);
    finish();
  }
}

function startSession(resetMap, runLocate, locateWaitMs) {
  state.sessionId++;
  var sid = state.sessionId;
  state.slotCache = {};
  state.deliveredSlots = {};
  state.slotMeta = {};
  state.fetchingSlots = {};
  state.cachedOrigin = 0;
  state.warmQ = [];
  state.warmActive = 0;
  state.txLo = [];
  if (resetMap) {
    state.mapPng = null;
    state.mapKey = null;
    state.mapSentKey = null;
    state.mapFetchingKey = null;
  }
  if (sid > 1) {
    var rst = {};
    rst[keys.SessionId] = sid;
    rst[keys.Reset] = resetMap ? 2 : 1;
    queueMessage(rst, {
      high: true,
      isLive: function () {
        return sid === state.sessionId;
      }
    });
  }
  // Start catalog fetch IMMEDIATELY in parallel with GPS!
  loadCatalogs(sid);
  if (runLocate) {
    state.locReady = false;
    locate(sid, locateWaitMs, function () {
      if (sid !== state.sessionId) {
        return;
      }
      state.locReady = true;
      maybeKickWork(sid);
    });
  } else {
    state.locReady = true;
    maybeKickWork(sid);
  }
}

function sendReadyIfSilent(sid) {
  setTimeout(function () {
    if (sid !== state.sessionId || state.readySent || state.txBusy || state.txHi.length) {
      return;
    }
    var ready = {};
    ready[keys.JSReady] = 1;
    ready[keys.SessionId] = sid;
    queueMessage(ready, { high: true });
  }, 80);
}

function pushCachedRadarSnapshot(sid) {
  var key = coordKey(state.view.lat, state.view.lon);
  var snap = loadCachedRadar(key);
  if (!snap || !snap.slots) {
    return;
  }
  state.cachedOrigin = snap.origin;
  var cursor = state.want ? state.want.cursor : catalog.NOW;
  var order = [cursor].concat(catalog.warmOrder(cursor));
  var i;
  for (i = 0; i < order.length; i++) {
    var slot = order[i];
    var entry = snap.slots[String(slot)];
    if (!entry) {
      continue;
    }
    var rle = entry.rle ? b64ToU8(entry.rle) : new Uint8Array(0);
    if (!rle) {
      continue;
    }
    state.slotMeta[slot] = {
      frameTime: entry.frameTime,
      rainPx: entry.rainPx || 0,
      rle: rle
    };
    state.deliveredSlots[slot] = true;
    queueBlob(
      rle,
      {
        sessionId: sid,
        cursor: slot,
        gen: slot === cursor ? state.inflight || 1 : 0,
        frameTime: entry.frameTime,
        rainPx: entry.rainPx || 0,
        origin: snap.origin
      },
      {
        high: slot === cursor,
        isLive: function () {
          return sid === state.sessionId;
        }
      }
    );
  }
}

Pebble.addEventListener("ready", function () {
  var hadCachedGps = Boolean(loadCachedGps());
  applySaved();
  state.sessionId = 1;
  state.readySent = false;
  state.slotCache = {};
  state.deliveredSlots = {};
  state.slotMeta = {};
  state.fetchingSlots = {};
  state.cachedOrigin = 0;
  state.warmQ = [];
  state.warmActive = 0;
  var sid = state.sessionId;

  // Start live catalog fetch IMMEDIATELY at t=0.
  loadCatalogs(sid);

  // If fixed location OR cached GPS exists, stream cached basemap + recent radar
  // at t=0ms with ZERO GPS wait, and verify GPS silently in the background.
  var instantLoc = state.locMode === "fixed" || hadCachedGps;
  if (instantLoc) {
    state.locReady = true;
    sendMapIfNeeded(sid);
    pushCachedRadarSnapshot(sid);
    sendReadyIfSilent(sid);
    if (state.locMode === "gps") {
      locate(sid, 0, function () {});
    }
  } else {
    state.locReady = false;
    sendReadyIfSilent(sid);
    locate(sid, 700, function () {
      if (sid !== state.sessionId) {
        return;
      }
      state.locReady = true;
      maybeKickWork(sid);
    });
  }
});

Pebble.addEventListener("showConfiguration", function () {
  Pebble.openURL(getClay().generateUrl());
});

Pebble.addEventListener("webviewclosed", function (e) {
  if (!e || !e.response) {
    return;
  }
  getClay().getSettings(e.response, false);
  location.resolve(getStorage(), jsonGet, function () {
    applySaved();
    startSession(true, true, 700);
  });
});

function getKey(payload, name) {
  if (payload[name] !== undefined) {
    return payload[name];
  }
  if (keys[name] !== undefined && payload[keys[name]] !== undefined) {
    return payload[keys[name]];
  }
  return undefined;
}

Pebble.addEventListener("appmessage", function (e) {
  var payload = e.payload || {};
  var isRefresh = getKey(payload, "Refresh") === 1;
  var cursor = getKey(payload, "SlotWanted");
  if (cursor === undefined) {
    cursor = getKey(payload, "Slot");
  }
  if (cursor === undefined && !isRefresh) {
    return;
  }
  if (cursor === undefined) {
    cursor = state.want ? state.want.cursor : catalog.NOW;
  }
  var reqId = getKey(payload, "RequestId");
  var gen = reqId !== undefined ? reqId : state.inflight + 1;
  state.inflight = gen;
  state.want = { cursor: cursor, gen: gen };

  if (getKey(payload, "IsMap") === 1) {
    state.mapSentKey = null;
  }

  if (isRefresh) {
    // Immediate non-blocking refresh: start radar right away and check GPS in background.
    startSession(false, state.locMode === "gps", 0);
    return;
  }

  // If catalog is stale (>10m) or previously failed, refresh automatically.
  var stale =
    (!hasAnyCatalog() && state.rvDone && state.libreDone) ||
    (state.catalogAt && Date.now() - state.catalogAt > CATALOG_TTL_MS);
  if (stale) {
    startSession(false, false);
    return;
  }

  // Always ensure basemap has been sent for this session, then deliver requested slot immediately.
  if (state.locReady) {
    sendMapIfNeeded(state.sessionId);
    if (hasAnyCatalog()) {
      delete state.deliveredSlots[cursor];
      deliverSlot(cursor, state.sessionId, true, function () {
        scheduleWarm(cursor, state.sessionId);
      });
    }
  }
});
