// Lets videos start playing straight away: it fetches the locked file piece by piece
// and unlocks each piece in the browser, using the key the page saved after the
// team password was entered. Without that key every request is refused.
const BASES = ["m/","../cg-entries-f40646-2/m/","../cg-entries-f40646-3/m/"];
const DB = "xmas-gallery";
let keyP = null;

function getKey() {
  if (!keyP) {
    keyP = new Promise((res, rej) => {
      const o = indexedDB.open(DB, 1);
      o.onupgradeneeded = () => o.result.createObjectStore("k");
      o.onerror = () => rej(o.error);
      o.onsuccess = () => {
        const g = o.result.transaction("k").objectStore("k").get("media");
        g.onsuccess = () => (g.result ? res(g.result) : rej(new Error("locked")));
        g.onerror = () => rej(g.error);
      };
    }).catch((e) => { keyP = null; throw e; });
  }
  return keyP;
}

function counter(ivHex, block) {
  const c = new Uint8Array(16);
  for (let i = 0; i < 8; i++) c[i] = parseInt(ivHex.substr(i * 2, 2), 16);
  new DataView(c.buffer).setBigUint64(8, BigInt(block));
  return c;
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("message", (e) => { if (e.data === "key-changed") keyP = null; });

self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  const i = u.pathname.indexOf("/__v/");
  if (i < 0 || u.origin !== self.location.origin) return;
  e.respondWith(serve(e.request, u, i).catch(() => new Response("", { status: 502 })));
});

async function serve(req, u, i) {
  const name = u.pathname.slice(i + 5);
  const size = Number(u.searchParams.get("n"));
  const iv = u.searchParams.get("iv") || "";
  const base = BASES[Number(u.searchParams.get("b"))];
  if (!/^[a-f0-9]{24}\.bin$/.test(name) || !/^[a-f0-9]{16}$/.test(iv) || !base || !(size > 0)) {
    return new Response("", { status: 404 });
  }
  let key;
  try { key = await getKey(); } catch (e) { return new Response("", { status: 403 }); }

  let s = 0, e = size - 1, partial = false;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") || "");
  if (m && (m[1] !== "" || m[2] !== "")) {
    partial = true;
    if (m[1] === "") s = Math.max(0, size - Number(m[2]));
    else { s = Number(m[1]); if (m[2] !== "") e = Math.min(Number(m[2]), size - 1); }
  }
  if (s > e || s >= size) return new Response("", { status: 416, headers: { "Content-Range": "bytes */" + size } });

  const aligned = s - (s % 16);
  const up = await fetch(new URL(base + name, self.registration.scope), { headers: { Range: "bytes=" + aligned + "-" + e } });
  if (!up.ok || !up.body) return new Response("", { status: 502 });
  const from = up.status === 206 ? aligned : 0; // where the bytes we were sent begin

  let block = from / 16, skip = s - from, left = e - s + 1, carry = new Uint8Array(0);
  const unlock = (bytes, at) => crypto.subtle.decrypt({ name: "AES-CTR", counter: counter(iv, at), length: 64 }, key, bytes);
  const emit = (out, ctl) => {
    if (skip) { const d = Math.min(skip, out.length); out = out.subarray(d); skip -= d; }
    if (out.length > left) out = out.subarray(0, left);
    left -= out.length;
    if (out.length) ctl.enqueue(out);
  };
  const ts = new TransformStream({
    async transform(chunk, ctl) {
      let buf = chunk;
      if (carry.length) { buf = new Uint8Array(carry.length + chunk.length); buf.set(carry); buf.set(chunk, carry.length); }
      const n = buf.length - (buf.length % 16);
      carry = buf.slice(n);
      if (!n) return;
      const out = new Uint8Array(await unlock(buf.subarray(0, n), block));
      block += n / 16;
      emit(out, ctl);
    },
    async flush(ctl) {
      if (carry.length) emit(new Uint8Array(await unlock(carry, block)), ctl);
    },
  });

  const headers = {
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Content-Length": String(e - s + 1),
    "Cache-Control": "no-store",
  };
  if (partial) headers["Content-Range"] = "bytes " + s + "-" + e + "/" + size;
  return new Response(up.body.pipeThrough(ts), { status: partial ? 206 : 200, headers });
}
