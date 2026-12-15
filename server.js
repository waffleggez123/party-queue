const express = require("express");
const crypto = require("crypto");

const { SPOTIFY_CLIENT_ID: ID, SPOTIFY_CLIENT_SECRET: SECRET, BASE_URL, HOST_KEY } = process.env;
if (!ID || !SECRET || !BASE_URL || !HOST_KEY) {
  console.error("ต้องตั้งค่า SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, BASE_URL, HOST_KEY (ดู .env.example)");
  process.exit(1);
}

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "2kb" }));
app.use(express.static("public"));

const REDIRECT = BASE_URL.replace(/\/$/, "") + "/callback";
const basic = Buffer.from(ID + ":" + SECRET).toString("base64");
let refreshToken = process.env.SPOTIFY_REFRESH_TOKEN || null;
let accessToken = null, expiresAt = 0, loginState = null;

async function tokenRequest(params) {
  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { Authorization: "Basic " + basic, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  if (!r.ok) throw new Error("token " + r.status);
  return r.json();
}

async function getAccess() {
  if (accessToken && Date.now() < expiresAt) return accessToken;
  if (!refreshToken) throw new Error("not_logged_in");
  const j = await tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
  accessToken = j.access_token;
  expiresAt = Date.now() + (j.expires_in - 60) * 1000;
  if (j.refresh_token) refreshToken = j.refresh_token;
  return accessToken;
}

async function spotify(path, opts = {}) {
  const t = await getAccess();
  return fetch("https://api.spotify.com/v1" + path, { ...opts, headers: { Authorization: "Bearer " + t } });
}

/* --- เจ้าของปาร์ตี้ล็อกอิน (ป้องกันด้วย HOST_KEY) --- */
app.get("/login", (req, res) => {
  if (req.query.key !== HOST_KEY) return res.status(403).send("ไม่มีสิทธิ์");
  loginState = crypto.randomBytes(16).toString("hex");
  const q = new URLSearchParams({
    response_type: "code",
    client_id: ID,
    scope: "user-modify-playback-state user-read-playback-state",
    redirect_uri: REDIRECT,
    state: loginState,
  });
  res.redirect("https://accounts.spotify.com/authorize?" + q);
});

app.get("/callback", async (req, res) => {
  if (!loginState || req.query.state !== loginState || !req.query.code) return res.status(400).send("ลิงก์ไม่ถูกต้อง");
  loginState = null;
  try {
    const j = await tokenRequest({ grant_type: "authorization_code", code: req.query.code, redirect_uri: REDIRECT });
    refreshToken = j.refresh_token;
    accessToken = j.access_token;
    expiresAt = Date.now() + (j.expires_in - 60) * 1000;
    res.type("html").send(
      "<meta charset=utf-8><body style='font-family:sans-serif;padding:20px'>" +
      "<h2>ล็อกอินสำเร็จ</h2><p>ถ้าเซิร์ฟเวอร์รีสตาร์ทแล้วต้องล็อกอินใหม่ ให้เก็บค่านี้ไว้ตั้งเป็น SPOTIFY_REFRESH_TOKEN:</p>" +
      "<textarea readonly rows=4 style='width:100%'>" + refreshToken + "</textarea>"
    );
  } catch (e) {
    res.status(500).send("ล็อกอินไม่สำเร็จ");
  }
});

/* --- API สำหรับแขก --- */
const cooldown = new Map(); // ip -> เวลาที่เพิ่มเพลงล่าสุด
const COOLDOWN_MS = 8000;

app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 100);
  if (!q) return res.json([]);
  try {
    const r = await spotify("/search?type=track&limit=8&q=" + encodeURIComponent(q));
    if (!r.ok) return res.status(502).json({ error: "ค้นหาไม่สำเร็จ" });
    const j = await r.json();
    res.json(j.tracks.items.map(t => ({
      uri: t.uri, name: t.name,
      artists: t.artists.map(a => a.name).join(", "),
      image: (t.album.images[2] || t.album.images[0] || {}).url || "",
    })));
  } catch (e) {
    res.status(503).json({ error: e.message === "not_logged_in" ? "เจ้าของปาร์ตี้ยังไม่ได้ล็อกอิน Spotify" : "ค้นหาไม่สำเร็จ" });
  }
});

app.post("/api/queue", async (req, res) => {
  const uri = String((req.body || {}).uri || "");
  if (!/^spotify:track:[A-Za-z0-9]{22}$/.test(uri)) return res.status(400).json({ error: "เพลงไม่ถูกต้อง" });
  const last = cooldown.get(req.ip) || 0;
  if (Date.now() - last < COOLDOWN_MS) return res.status(429).json({ error: "รอสักครู่ก่อนเพิ่มเพลงถัดไป" });
  try {
    const r = await spotify("/me/player/queue?uri=" + encodeURIComponent(uri), { method: "POST" });
    if (r.status === 404) return res.status(409).json({ error: "ไม่พบอุปกรณ์ที่เล่นอยู่ ให้เจ้าของเปิด Spotify แล้วกดเล่นเพลงก่อน" });
    if (r.status === 403) return res.status(403).json({ error: "บัญชีเจ้าของปาร์ตี้ต้องเป็น Premium" });
    if (!r.ok) return res.status(502).json({ error: "เพิ่มเพลงไม่สำเร็จ" });
    cooldown.set(req.ip, Date.now());
    res.json({ ok: true });
  } catch (e) {
    res.status(503).json({ error: "เจ้าของปาร์ตี้ยังไม่ได้ล็อกอิน Spotify" });
  }
});

app.get("/api/queue", async (req, res) => {
  try {
    const r = await spotify("/me/player/queue");
    if (!r.ok) return res.json({ now: null, queue: [] });
    const j = await r.json();
    const fmt = t => t && { name: t.name, artists: t.artists.map(a => a.name).join(", "), image: ((t.album && t.album.images) || []).slice(-2)[0]?.url || "" };
    res.json({ now: fmt(j.currently_playing), queue: (j.queue || []).slice(0, 15).map(fmt) });
  } catch (e) {
    res.json({ now: null, queue: [] });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log("เปิดที่ " + BASE_URL + " (พอร์ต " + port + ")"));
