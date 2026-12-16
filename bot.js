"use strict";

const fs = require("fs");
const path = require("path");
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
  return db.developers.includes(String(id));
}

function isAdmin(id) {
  return db.admins.includes(String(id));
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

async function startBot() {
  let appState;

  try {
    if (process.env.APPSTATE_JSON) {
      appState = JSON.parse(process.env.APPSTATE_JSON);
    } else if (fs.existsSync(APPSTATE)) {
      appState = JSON.parse(fs.readFileSync(APPSTATE, "utf8"));
    } else {
      throw new Error("APPSTATE_MISSING");
    }

    if (!Array.isArray(appState) || !appState.length) {
      throw new Error("Invalid appstate format");
    }
  } catch (err) {
    console.error("تعذر تحميل جلسة Messenger. أضف APPSTATE_JSON في إعدادات الاستضافة أو appstate.json محلياً.");
    return;
  }

  loadDB();

  login(
    { appState },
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
      if (err) {
        console.error("فشل تسجيل الدخول:", err.message || err);
        return;
      }

      api = loggedApi;
      botID = String(api.getCurrentUserID());

      // تحديد المطور الأساسي في أول تشغيل فقط.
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

      console.log("==================================");
      console.log("Goddess Messenger يعمل الآن");
      console.log("Bot ID:", botID);
      console.log("Root developer:", db.rootDeveloper);
      console.log("==================================");

      setInterval(() => {
        checkProtections().catch(err => {
          console.error("[PROTECTION LOOP]", err.message || err);
        });
      }, CHECK_INTERVAL);

      api.listenMqtt((listenError, event) => {
        if (listenError) {
          console.error("[MQTT]", listenError.message || listenError);
          return;
        }

        handleMessage(event).catch(err => {
          console.error("[MESSAGE]", err.message || err);
        });
      });
    }
  );
}

process.on("uncaughtException", err => {
  console.error("[FATAL]", err.message || err);
});

process.on("unhandledRejection", err => {
  console.error("[PROMISE]", err && (err.message || err));
});

// خادم الواجهة: يقدّم لوحة التحكم على PORT (Railway) أو 8080.
require("http").createServer((req, res) => {
  const url = (req.url || "/").split("?")[0];
  if (url === "/health") { res.writeHead(200); return res.end("ok"); }
  fs.readFile(path.join(__dirname, "angela_25_wings_panel.html"), (e, data) => {
    if (e) { res.writeHead(500); return res.end("panel missing"); }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(data);
  });
}).listen(process.env.PORT || 8080, "0.0.0.0", () => {
  console.log("Panel listening on", process.env.PORT || 8080);
});

startBot();
