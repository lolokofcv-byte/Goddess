"use strict";

const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { login } = require("ws3-fca");

require("dotenv").config();

const CONFIG = require(fs.existsSync(path.join(__dirname, "config.js")) ? "./config" : "./config.example");
const APPSTATE = path.join(__dirname, "appstate.json");
const DB_FILE = path.resolve(__dirname, CONFIG.database);

const MIN_SECONDS = CONFIG.minProtectionSeconds || 5;
const MAX_SECONDS = CONFIG.maxProtectionSeconds || 3600;
const CHECK_INTERVAL = CONFIG.protectionCheckInterval || 1000;

let api;
let botID;
const PANEL_FILE = path.join(path.dirname(DB_FILE), "panel.json");
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || "curse";
let panel = defaultPanel();
const status = { state: "idle", botID: null, wing: null, errors: [] };
let sessionGen = 0;
let stopListener = null;
let protectionTimer = null;

function defaultPanel() {
  return {
    botPower: true,
    developers: [],
    admins: [],
    wings: Array.from({ length: 25 }, (_, i) => ({
      id: i + 1,
      name: i === 0 ? "ANGEL-CORE" : "WING-" + String(i + 1).padStart(2, "0"),
      tag: "",
      enabled: false,
      cookies: ""
    }))
  };
}
let startedAt = Date.now();
let db = {
  admins: [],
  developers: [],
  nameProtection: {},
  nicknameProtection: {}
};

function normalizeDB() {
  if (!Array.isArray(db.admins)) db.admins = [];
  if (!Array.isArray(db.developers)) db.developers = [];
  if (!db.nameProtection || typeof db.nameProtection !== "object") {
    db.nameProtection = {};
  }
  if (!db.nicknameProtection || typeof db.nicknameProtection !== "object") {
    db.nicknameProtection = {};
  }
}

function saveDB() {
  const temp = DB_FILE + ".tmp";
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  fs.writeFileSync(temp, JSON.stringify(db, null, 2));
  fs.renameSync(temp, DB_FILE);
}

function loadDB() {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });

  if (fs.existsSync(DB_FILE)) {
    db = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  }

  normalizeDB();
}

function uniquePush(list, id) {
  id = String(id);
  if (!list.includes(id)) list.push(id);
}

function isDeveloper(id) {
  return db.developers.includes(String(id)) || panel.developers.includes(String(id));
}

function isAdmin(id) {
  return db.admins.includes(String(id)) || panel.admins.includes(String(id));
}

function isPrivileged(id) {
  return isDeveloper(id) || isAdmin(id);
}

function getIDs(list) {
  if (!Array.isArray(list)) return [];

  return list.map(item => {
    if (item && typeof item === "object") {
      return String(item.id || item.userID || item.uid || "");
    }
    return String(item);
  }).filter(Boolean);
}

async function send(threadID, message) {
  return api.sendMessage(String(message), threadID);
}

async function getInfo(threadID) {
  return api.getThreadInfo(threadID);
}

function validSeconds(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= MIN_SECONDS && n <= MAX_SECONDS
    ? n
    : null;
}

function helpText() {
  return [
    "👑 Goddess Messenger",
    "",
    "===== أوامر الحماية =====",
    "/nm الاسم الثواني - حماية اسم المجموعة",
    "/nm off - إيقاف حماية الاسم",
    "/nsk الثواني - حماية ألقاب جميع الأعضاء",
    "/nsk off - إيقاف حماية الألقاب",
    "",
    "===== الإدارة =====",
    "/ad - إضافة مشرف بالرد على رسالته",
    "/ad off - إزالة مشرف بالرد على رسالته",
    "/adf - إضافة مطور بالرد على رسالته",
    "/adf off - إزالة مطور بالرد على رسالته",
    "",
    "===== أوامر عامة =====",
    "/بتايم - مدة تشغيل البوت",
    "/حذف أو /حدف - حذف رسالة البوت التي ترد عليها",
    "/help - عرض المساعدة",
    "",
    `مدة الحماية المقبولة: ${MIN_SECONDS} إلى ${MAX_SECONDS} ثانية.`
  ].join("\n");
}

async function requireGroup(threadID, event) {
  if (!event.isGroup) {
    await send(threadID, "هذا الأمر يعمل داخل المجموعات فقط.");
    return null;
  }

  const info = await getInfo(threadID);

  if (!info || !Array.isArray(info.participantIDs)) {
    await send(threadID, "تعذر قراءة معلومات المجموعة.");
    return null;
  }

  return info;
}

async function requireBotAdmin(threadID, info) {
  const admins = getIDs(info.adminIDs);

  if (!admins.includes(String(botID))) {
    await send(threadID, "يجب منح حساب البوت صلاحية مشرف في المجموعة أولاً.");
    return false;
  }

  return true;
}

async function handleDelete(event) {
  const reply = event.messageReply;

  if (!reply || !reply.messageID) return;
  if (String(reply.senderID) !== String(botID)) return;

  try {
    await api.unsendMessage(reply.messageID);
  } catch (err) {
    console.error("[DELETE]", err.message || err);
  }
}

async function handleNameProtection(args, event) {
  const threadID = event.threadID;

  if (args.toLowerCase() === "off") {
    if (db.nameProtection[threadID]) {
      delete db.nameProtection[threadID];
      saveDB();
    }

    await send(threadID, "تم إيقاف حماية اسم المجموعة.");
    return;
  }

  const match = args.match(/^(.+)\s+(\d+)$/);

  if (!match) {
    await send(threadID, "الاستخدام: /nm الاسم الثواني");
    return;
  }

  const title = match[1].trim();
  const seconds = validSeconds(match[2]);

  if (!title || !seconds) {
    await send(threadID, `حدد مدة بين ${MIN_SECONDS} و${MAX_SECONDS} ثانية.`);
    return;
  }

  const info = await requireGroup(threadID, event);
  if (!info) return;
  if (!(await requireBotAdmin(threadID, info))) return;

  try {
    await api.gcname(title, threadID);

    db.nameProtection[threadID] = {
      title,
      seconds,
      lastCheck: Date.now()
    };

    saveDB();
    await send(threadID, `تم تفعيل حماية اسم المجموعة.\nالاسم: ${title}\nالفحص كل ${seconds} ثانية.`);
  } catch (err) {
    await send(threadID, "فشل تغيير اسم المجموعة: " + (err.message || err));
  }
}

async function handleNicknameProtection(args, event) {
  const threadID = event.threadID;

  if (args.toLowerCase() === "off") {
    if (db.nicknameProtection[threadID]) {
      delete db.nicknameProtection[threadID];
      saveDB();
    }

    await send(threadID, "تم إيقاف حماية ألقاب الأعضاء.");
    return;
  }

  const seconds = validSeconds(args.trim());

  if (!seconds) {
    await send(threadID, `الاستخدام: /nsk الثواني\nالمدة المقبولة: ${MIN_SECONDS} إلى ${MAX_SECONDS}.`);
    return;
  }

  const info = await requireGroup(threadID, event);
  if (!info) return;
  if (!(await requireBotAdmin(threadID, info))) return;

  const nicknames = {};
  const participants = info.participantIDs.map(String);
  const current = info.nicknames || {};

  for (const id of participants) {
    nicknames[id] = typeof current[id] === "string" ? current[id] : "";
  }

  db.nicknameProtection[threadID] = {
    seconds,
    nicknames,
    lastCheck: Date.now()
  };

  saveDB();

  await send(
    threadID,
    `تم تفعيل حماية ألقاب جميع الأعضاء.\nعدد الأعضاء المحفوظة ألقابهم: ${participants.length}\nالفحص كل ${seconds} ثانية.`
  );
}

async function handleAdminCommand(command, args, event) {
  const threadID = event.threadID;

  // إدارة المشرفين والمطورين للمطورين فقط.
  if (!isDeveloper(event.senderID)) return;

  const reply = event.messageReply;

  if (!reply || !reply.senderID) {
    await send(threadID, "يجب الرد على رسالة الشخص المطلوب.");
    return;
  }

  const target = String(reply.senderID);
  const removing = args.trim().toLowerCase() === "off";

  if (target === String(botID)) {
    await send(threadID, "لا يمكن تنفيذ هذا التغيير على حساب البوت.");
    return;
  }

  if (command === "ad") {
    if (removing) {
      if (!db.admins.includes(target)) {
        await send(threadID, "هذا الشخص ليس مشرفاً.");
        return;
      }

      db.admins = db.admins.filter(id => id !== target);
      saveDB();
      await send(threadID, "تمت إزالة المشرف.");
    } else {
      uniquePush(db.admins, target);
      saveDB();
      await send(threadID, "تمت إضافة المشرف.");
    }

    return;
  }

  if (command === "adf") {
    if (removing) {
      if (target === String(db.rootDeveloper)) {
        await send(threadID, "لا يمكن إزالة المطور الأساسي.");
        return;
      }

      if (!db.developers.includes(target)) {
        await send(threadID, "هذا الشخص ليس مطوراً.");
        return;
      }

      db.developers = db.developers.filter(id => id !== target);
      saveDB();
      await send(threadID, "تمت إزالة المطور.");
    } else {
      uniquePush(db.developers, target);
      saveDB();
      await send(threadID, "تمت إضافة المطور.");
    }
  }
}

async function handleMessage(event) {
  if (!panel.botPower) return;
  if (!event || !event.threadID || !event.senderID) return;
  if (!["message", "message_reply"].includes(event.type)) return;

  const body = String(event.body || "").trim();
  if (!body) return;

  const parts = body.split(/\s+/);
  const command = parts.shift().replace(/^\//, "").toLowerCase();
  const args = parts.join(" ");

  const known = [
    "nm", "nsk", "ad", "adf",
    "حذف", "حدف", "بتايم", "help", "start"
  ];

  if (!known.includes(command)) {
    if (!isPrivileged(event.senderID)) return;
    if (zettsu && typeof zettsu.handle === "function") {
      try {
        await zettsu.handle({ api, event, db, botID });
      } catch (zettsuErr) {
        console.error("[ZETTSU]", zettsuErr && (zettsuErr.message || zettsuErr));
      }
    }
    return;
  }

  try {
    // الحذف صامت، ولا يحذف إلا رسالة البوت المردود عليها.
    if (command === "حذف" || command === "حدف") {
      await handleDelete(event);
      return;
    }

    if (command === "help" || command === "start") {
      await send(event.threadID, helpText());
      return;
    }

    if (command === "بتايم") {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      const hours = Math.floor(seconds / 3600);
      const minutes = Math.floor((seconds % 3600) / 60);
      const rest = seconds % 60;

      await send(event.threadID, `مدة تشغيل Goddess:\n${hours} ساعة و${minutes} دقيقة و${rest} ثانية.`);
      return;
    }

    // تجاهل الأوامر الإدارية من غير المصرح لهم بصمت.
    if (!isPrivileged(event.senderID)) return;

    if (command === "nm") {
      await handleNameProtection(args, event);
      return;
    }

    if (command === "nsk") {
      await handleNicknameProtection(args, event);
      return;
    }

    if (command === "ad" || command === "adf") {
      await handleAdminCommand(command, args, event);
    }
  } catch (err) {
    console.error("[COMMAND]", command, err.message || err);

    if (command !== "حذف" && command !== "حدف") {
      try {
        await send(event.threadID, "حدث خطأ أثناء تنفيذ الأمر.");
      } catch (_) {}
    }
  }
}

const zettsu = require("./zettsu");

let protectionBusy = false;

async function checkProtections() {
  if (!api || protectionBusy) return;
  protectionBusy = true;

  try {
    const now = Date.now();

    for (const [threadID, entry] of Object.entries(db.nameProtection)) {
      if (!entry || !entry.title || !entry.seconds) continue;
      if (now - (entry.lastCheck || 0) < entry.seconds * 1000) continue;

      entry.lastCheck = now;
      saveDB();

      try {
        const info = await getInfo(threadID);

        if (info && info.threadName !== entry.title) {
          await api.gcname(entry.title, threadID);
          console.log("[NAME-PROTECTION] Restored:", threadID);
        }
      } catch (err) {
        console.error("[NAME-PROTECTION]", threadID, err.message || err);
      }
    }

    for (const [threadID, entry] of Object.entries(db.nicknameProtection)) {
      if (!entry || !entry.seconds || !entry.nicknames) continue;
      if (now - (entry.lastCheck || 0) < entry.seconds * 1000) continue;

      entry.lastCheck = now;
      saveDB();

      try {
        const info = await getInfo(threadID);
        if (!info || !Array.isArray(info.participantIDs)) continue;

        const participants = info.participantIDs.map(String);
        const current = info.nicknames || {};
        let changed = false;

        // حفظ لقب أي عضو جديد عند دخوله.
        for (const id of participants) {
          if (!Object.prototype.hasOwnProperty.call(entry.nicknames, id)) {
            entry.nicknames[id] =
              typeof current[id] === "string" ? current[id] : "";
            changed = true;
          }
        }

        // استعادة اللقب الفردي لكل عضو، دون استخدام لقب موحد للجميع.
        for (const id of participants) {
          const saved = entry.nicknames[id];
          const actual = typeof current[id] === "string" ? current[id] : "";

          if (saved !== actual) {
            await api.nickname(saved, threadID, id);
            console.log("[NICKNAME-PROTECTION] Restored:", threadID, id);
          }
        }

        if (changed) saveDB();
      } catch (err) {
        console.error("[NICKNAME-PROTECTION]", threadID, err.message || err);
      }
    }
  } finally {
    protectionBusy = false;
  }
}


// ---------- لوحة التحكم + إدارة الجلسة ----------

function pushError(msg) {
  const text = String(msg);
  console.error("[PANEL]", text);
  status.errors.unshift({ time: new Date().toISOString(), text });
  if (status.errors.length > 50) status.errors.length = 50;
}

function loadPanel() {
  const base = defaultPanel();
  try {
    if (fs.existsSync(PANEL_FILE)) {
      const p = JSON.parse(fs.readFileSync(PANEL_FILE, "utf8"));
      base.botPower = p.botPower !== false;
      base.developers = getIDs(p.developers);
      base.admins = getIDs(p.admins);
      base.wings = base.wings.map((w, i) => Object.assign(w, p.wings && p.wings[i] ? {
        name: String(p.wings[i].name || w.name),
        tag: String(p.wings[i].tag || ""),
        enabled: Boolean(p.wings[i].enabled),
        cookies: String(p.wings[i].cookies || "")
      } : {}));
    }
  } catch (err) {
    pushError("تعذر قراءة panel.json: " + err.message);
  }
  panel = base;
}

function savePanel() {
  fs.mkdirSync(path.dirname(PANEL_FILE), { recursive: true });
  const temp = PANEL_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(panel, null, 2));
  fs.renameSync(temp, PANEL_FILE);
}

// يقبل مصفوفة JSON (appstate) أو نص "name=value; name2=value2".
function parseCookies(text) {
  text = String(text || "").trim();
  if (!text) return null;

  let arr = null;
  if (text[0] === "[" || text[0] === "{") {
    const parsed = JSON.parse(text);
    arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.cookies) ? parsed.cookies : null);
  } else {
    arr = text.split(";").map(p => p.trim()).filter(Boolean).map(p => {
      const idx = p.indexOf("=");
      return idx > 0 ? { key: p.slice(0, idx).trim(), value: p.slice(idx + 1).trim() } : null;
    }).filter(Boolean);
  }

  if (!Array.isArray(arr) || !arr.length) throw new Error("صيغة الكوكيز غير صالحة");

  const out = arr.map(c => ({
    key: c.key || c.name,
    value: c.value,
    domain: c.domain || "facebook.com",
    path: c.path || "/",
    hostOnly: c.hostOnly || false,
    creation: c.creation || new Date().toISOString(),
    lastAccessed: c.lastAccessed || new Date().toISOString()
  })).filter(c => c.key && c.value !== undefined);

  if (!out.some(c => c.key === "c_user") || !out.some(c => c.key === "xs")) {
    throw new Error("الكوكيز ناقصة: لازم تحتوي c_user و xs");
  }
  return out;
}

function pickAppState() {
  for (const w of panel.wings) {
    if (!w.enabled || !w.cookies.trim()) continue;
    try {
      return { appState: parseCookies(w.cookies), wing: w };
    } catch (err) {
      pushError("كوكيز #" + w.id + " (" + w.name + "): " + err.message);
    }
  }

  try {
    if (process.env.APPSTATE_JSON) return { appState: JSON.parse(process.env.APPSTATE_JSON), wing: null };
    if (fs.existsSync(APPSTATE)) return { appState: JSON.parse(fs.readFileSync(APPSTATE, "utf8")), wing: null };
  } catch (err) {
    pushError("APPSTATE غير صالح: " + err.message);
  }
  return null;
}

function disconnect() {
  sessionGen++;
  if (stopListener) { try { stopListener(); } catch (_) {} stopListener = null; }
  if (protectionTimer) { clearInterval(protectionTimer); protectionTimer = null; }
  api = null;
  botID = null;
  status.botID = null;
  status.wing = null;
}

function connect() {
  disconnect();
  const gen = sessionGen;

  if (!panel.botPower) { status.state = "stopped"; return; }

  const picked = pickAppState();
  if (!picked) { status.state = "no_cookies"; return; }

  status.state = "connecting";

  login(
    { appState: picked.appState },
    {
      online: true,
      updatePresence: true,
      selfListen: false,
      listenEvents: false,
      autoMarkRead: true,
      autoMarkDelivery: true,
      randomUserAgent: false
    },
    (err, loggedApi) => {
      if (gen !== sessionGen) return;
      if (err) {
        status.state = "error";
        pushError("فشل تسجيل الدخول: " + (err.message || err.error || JSON.stringify(err)));
        return;
      }

      api = loggedApi;
      botID = String(api.getCurrentUserID());
      status.state = "connected";
      status.botID = botID;
      status.wing = picked.wing ? picked.wing.id : null;

      const configuredOwner = String(CONFIG.ownerId || "").trim();
      if (configuredOwner) {
        db.rootDeveloper = configuredOwner;
        uniquePush(db.developers, configuredOwner);
      } else if (!db.developers.length) {
        db.rootDeveloper = botID;
        uniquePush(db.developers, botID);
      } else if (!db.rootDeveloper) {
        db.rootDeveloper = db.developers[0];
      }
      saveDB();

      console.log("Goddess Messenger يعمل الآن | Bot ID:", botID);

      protectionTimer = setInterval(() => {
        checkProtections().catch(e => console.error("[PROTECTION LOOP]", e.message || e));
      }, CHECK_INTERVAL);

      Promise.resolve(api.listenMqtt((listenError, event) => {
        if (gen !== sessionGen) return;
        if (listenError) {
          pushError("MQTT: " + (listenError.message || listenError));
          return;
        }
        handleMessage(event).catch(e => console.error("[MESSAGE]", e.message || e));
      })).then(emitter => {
        if (gen !== sessionGen) { try { emitter && emitter.stop && emitter.stop(); } catch (_) {} return; }
        if (emitter && typeof emitter.stop === "function") stopListener = () => emitter.stop();
      }).catch(e => pushError("MQTT: " + (e.message || e)));
    }
  );
}

function publicState() {
  return {
    botPower: panel.botPower,
    developers: panel.developers,
    admins: panel.admins,
    wings: panel.wings.map(w => ({
      id: w.id, name: w.name, tag: w.tag, enabled: w.enabled, hasCookies: Boolean(w.cookies.trim())
    })),
    status
  };
}

function applyPanelUpdate(body) {
  const before = JSON.stringify([panel.botPower, panel.wings.map(w => [w.enabled, w.cookies])]);

  if (typeof body.botPower === "boolean") panel.botPower = body.botPower;
  if (Array.isArray(body.developers)) panel.developers = getIDs(body.developers);
  if (Array.isArray(body.admins)) panel.admins = getIDs(body.admins);

  if (Array.isArray(body.wings)) {
    for (const w of body.wings) {
      const target = panel.wings[Number(w && w.id) - 1];
      if (!target) continue;
      if (typeof w.name === "string") target.name = w.name.slice(0, 60);
      if (typeof w.tag === "string") target.tag = w.tag.slice(0, 60);
      if (typeof w.enabled === "boolean") target.enabled = w.enabled;
      if (typeof w.cookies === "string" && w.cookies.trim()) target.cookies = w.cookies.trim();
      if (w.clearCookies === true) target.cookies = "";
    }
  }

  savePanel();

  const after = JSON.stringify([panel.botPower, panel.wings.map(w => [w.enabled, w.cookies])]);
  if (before !== after || body.reconnect === true) connect();
}

const failedLogins = new Map();

function authorized(req) {
  const given = String(req.headers["x-panel-key"] || "");
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(PANEL_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", chunk => {
      data += chunk;
      if (data.length > 2 * 1024 * 1024) { reject(new Error("too large")); req.destroy(); }
    });
    req.on("end", () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); }
    });
  });
}

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

http.createServer(async (req, res) => {
  const url = (req.url || "/").split("?")[0];

  try {
    if (url === "/health") { res.writeHead(200); return res.end("ok"); }

    if (url.startsWith("/api/")) {
      const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
      const rec = failedLogins.get(ip) || { n: 0, t: Date.now() };
      if (Date.now() - rec.t > 60000) { rec.n = 0; rec.t = Date.now(); }
      if (rec.n >= 8) return json(res, 429, { error: "محاولات كثيرة، انتظر دقيقة" });

      if (!authorized(req)) {
        rec.n++;
        failedLogins.set(ip, rec);
        return json(res, 401, { error: "كلمة سر خطأ" });
      }

      if (url === "/api/state" && req.method === "GET") return json(res, 200, publicState());

      if (url === "/api/state" && req.method === "POST") {
        applyPanelUpdate(await readBody(req));
        return json(res, 200, publicState());
      }

      return json(res, 404, { error: "not found" });
    }

    fs.readFile(path.join(__dirname, "angela_25_wings_panel.html"), (e, data) => {
      if (e) { res.writeHead(500); return res.end("panel missing"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(data);
    });
  } catch (err) {
    json(res, 400, { error: String(err.message || err) });
  }
}).listen(process.env.PORT || 8080, "0.0.0.0", () => {
  console.log("Panel listening on", process.env.PORT || 8080);
});

process.on("uncaughtException", err => {
  console.error("[FATAL]", err.message || err);
});

process.on("unhandledRejection", err => {
  console.error("[PROMISE]", err && (err.message || err));
});

loadDB();
loadPanel();
connect();
