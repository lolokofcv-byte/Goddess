"use strict";

const fs = require("fs");
const path = require("path");

const CONFIG_PATH = process.env.BOT_ZETTSU_CONFIG || path.join(process.env.BOT_DATA_DIR || __dirname, "zettsu_config.json");
const DM_CONTACTS_PATH = process.env.BOT_DM_CONTACTS || path.join(process.env.BOT_DATA_DIR || __dirname, "dm_contacts.json");

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const data = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      return {
        interval: Number(data.interval) > 0 ? Number(data.interval) : 45,
        decoration: String(data.decoration || "tyu 👑"),
        spamText: String(data.spamText || "tyu 👑")
      };
    }
  } catch (_) {}

  return {
    interval: 45,
    decoration: "tyu 👑",
    spamText: "tyu 👑"
  };
}

function saveConfig(cfg) {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8");
  } catch (_) {}
}

function loadSavedDMContacts() {
  try {
    if (fs.existsSync(DM_CONTACTS_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(DM_CONTACTS_PATH, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (_) {}
  return {};
}

function saveDMContacts(mapObj) {
  try {
    fs.writeFileSync(DM_CONTACTS_PATH, JSON.stringify(mapObj, null, 2), "utf8");
  } catch (_) {}
}

function buildProfileLink(uid, threadObj) {
  const idStr = String(uid);
  if (threadObj && typeof threadObj.vanity === "string" && threadObj.vanity.trim()) {
    return `https://www.facebook.com/${threadObj.vanity.trim()}`;
  }
  if (threadObj && typeof threadObj.profileUrl === "string" && threadObj.profileUrl.trim()) {
    return threadObj.profileUrl.trim();
  }
  return `https://www.facebook.com/profile.php?id=${idStr}`;
}

function getUserInfoAsync(api, uid) {
  return new Promise((resolve) => {
    if (!api || typeof api.getUserInfo !== "function") {
      return resolve(null);
    }
    let settled = false;
    const done = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    try {
      const res = api.getUserInfo(String(uid), (err, ret) => {
        if (err) return done(null);
        done(ret);
      });
      if (res && typeof res.then === "function") {
        res.then(done).catch(() => done(null));
      }
    } catch (_) {
      done(null);
    }
  });
}

async function recordIncomingDM(api, event) {
  if (!event || !event.senderID || !event.threadID) return;
  const senderID = String(event.senderID);
  const threadID = String(event.threadID);

  let botID = "";
  if (api && typeof api.getCurrentUserID === "function") {
    try {
      botID = String(api.getCurrentUserID() || "");
    } catch (_) {}
  }

  if (!senderID || senderID === botID) return;

  const isPrivate =
    event.isGroup === false ||
    threadID === senderID;

  if (!isPrivate) return;

  const contactsMap = loadSavedDMContacts();
  const existing = contactsMap[senderID] || {
    userID: senderID,
    threadID: threadID,
    name: `مستخدم ${senderID}`,
    link: `https://www.facebook.com/profile.php?id=${senderID}`,
    lastSeen: Date.now()
  };

  existing.threadID = threadID;
  existing.lastSeen = Date.now();

  if (!existing.name || existing.name.startsWith("مستخدم ")) {
    const infoMap = await getUserInfoAsync(api, senderID);
    const u = infoMap && (infoMap[senderID] || Object.values(infoMap)[0]);
    if (u) {
      const fetchedName = String(u.name || u.firstName || "").trim();
      if (fetchedName) existing.name = fetchedName;
      if (u.profileUrl) existing.link = String(u.profileUrl).trim();
      else if (u.vanity) existing.link = `https://www.facebook.com/${String(u.vanity).trim()}`;
    }
  }

  contactsMap[senderID] = existing;
  saveDMContacts(contactsMap);
}

const zettsuTimers = new Map();
// ===== نظام التكرار الذكي: 3 رسائل -> 16 دقيقة -> تناخت فقط -> عودة فورية =====
const smartSpamStates = global.__imperialSmartSpamStates || (global.__imperialSmartSpamStates = new Map());
const TANAKHT_MSG = "يماك تناخت 😂";
const SILENT_WAIT_MS = 16 * 60 * 1000;

function clearSmartSpamState(tid) {
  const key = String(tid);
  const st = smartSpamStates.get(key);
  if (st && st.sleepTimer) {
    clearTimeout(st.sleepTimer);
  }
  smartSpamStates.delete(key);
}

function handleSmartUserMessage(api, event) {
  if (!event || !event.threadID || !event.senderID) return;
  const tid = String(event.threadID);
  const senderID = String(event.senderID);

  let botID = "";
  if (api && typeof api.getCurrentUserID === "function") {
    try {
      botID = String(api.getCurrentUserID() || "");
    } catch (_) {}
  }
  if (!senderID || (botID && senderID === botID)) return;

  const st = smartSpamStates.get(tid);
  if (!st) return;

  st.consecutiveBotMsgs = 0;

  // إذا كان في وضع الانتظار/التناخت، يستأنف فوراً بنفس الثواني المحددة الأصلية
  if (st.sleeping) {
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.sleeping = false;
    startSpamForThread(api, tid, st.cfg, { resetOnly: true });
  }
}

const zettsuPendingSelection = new Map();
const groupCacheByRequester = new Map();
const dmUsersCacheByRequester = new Map();

function buildSettingsCard(cfg, targetLabel = null) {
  const targetLine = targetLabel ? `📌 الهدف: ${targetLabel}\n` : "";
  return (
    "𝐈𝐌𝐏𝐄𝐑𝐈𝐔𝐌 — تحكم الإرسال\n\n" +
    "━━━「 الإعدادات 」━━━\n" +
    targetLine +
    `⏱️ الفاصل الزمني الحالي: ${cfg.interval} ثانية\n` +
    `📝 النص الحالي: ${cfg.spamText}\n` +
    "╰━━━━━━━━━━━━━━━━━━━━━━╯"
  );
}

function parseNawafePayload(rawPayload, fallbackInterval) {
  let textPart = String(rawPayload || "").trim();
  let interval = fallbackInterval;

  // التقاط الثواني في النهاية (مثل: 35ث ، 35 ث ، 35ت ، 35 ت ، 35s ، أو رقم في النهاية) وإزالتها من النص
  const endMatch = textPart.match(/(?:^|[\s\u00A0]+)(?:ت|ث|ثانية|ثواني|s|sec)?\s*(\d{1,4})\s*(?:ث|ثانية|ثواني|s|sec|ت)?$/iu);
  if (endMatch) {
    const candidateSec = parseInt(endMatch[1], 10);
    if (!isNaN(candidateSec) && candidateSec > 0 && candidateSec <= 3600) {
      const candidateText = textPart.slice(0, endMatch.index).trim();
      if (candidateText) {
        interval = candidateSec;
        textPart = candidateText;
      }
    }
  }

  return {
    spamText: textPart,
    interval
  };
}

function sendNawafeMessage(api, ...args) {
  // مسار مباشر مستقل لتكرار زيتسو بدون أي تعديل أو شرط إيموجي
  if (typeof api.sendMessageZettsuRaw === "function") {
    return api.sendMessageZettsuRaw.apply(api, args);
  }
  if (typeof api.sendMessageZettsu === "function") {
    return api.sendMessageZettsu.apply(api, args);
  }
  if (typeof api.__rawSendMessage === "function") {
    return api.__rawSendMessage.apply(api, args);
  }
  return api.sendMessage.apply(api, args);
}

function startSpamForThread(api, targetThreadID, cfg, opts = {}) {
  const tid = String(targetThreadID);
  if (zettsuTimers.has(tid)) {
    clearTimeout(zettsuTimers.get(tid));
    zettsuTimers.delete(tid);
  }

  const prev = smartSpamStates.get(tid);
  if (prev && prev.sleepTimer) {
    clearTimeout(prev.sleepTimer);
  }

  const state = {
    cfg: { ...cfg },
    consecutiveBotMsgs: 0,
    sleeping: false,
    sleepTimer: null
  };
  smartSpamStates.set(tid, state);

  async function enterSleepAndTanakht() {
    const cur = smartSpamStates.get(tid);
    if (!cur) return;
    if (zettsuTimers.has(tid)) {
      clearTimeout(zettsuTimers.get(tid));
      zettsuTimers.delete(tid);
    }
    cur.sleeping = true;
    console.log(`[SMART SPAM] 3 رسائل بدون رد في ${tid} -> انتظار 16 دقيقة لإرسال: ${TANAKHT_MSG}`);
    cur.sleepTimer = setTimeout(async () => {
      const latest = smartSpamStates.get(tid);
      if (!latest || !latest.sleeping) return;
      try {
        await sendNawafeMessage(api, TANAKHT_MSG, tid);
        console.log(`[SMART SPAM] تم إرسال (${TANAKHT_MSG}) إلى ${tid}`);
      } catch (err) {
        console.error("[TANAKHT SEND ERROR]", err);
        try {
          if (api && typeof api.sendMessage === "function") {
            await sendNawafeMessage(api, TANAKHT_MSG, tid);
            console.log(`[SMART SPAM] تم إرسال التناخت عبر المسار الاحتياطي إلى ${tid}`);
          }
        } catch (fallbackErr) {
          console.error("[TANAKHT FALLBACK ERROR]", fallbackErr);
        }
      }
    }, SILENT_WAIT_MS);
  }

  async function spamLoop() {
    const cur = smartSpamStates.get(tid);
    if (!cur || cur.sleeping || !zettsuTimers.has(tid)) return;

    try {
      await sendNawafeMessage(api, cur.cfg.spamText, tid);
      cur.consecutiveBotMsgs += 1;
    } catch (err) {
      console.error("[NAWAFE SPAM ERROR]", err);
    }

    if (cur.consecutiveBotMsgs >= 3) {
      await enterSleepAndTanakht();
      return;
    }

    if (zettsuTimers.has(tid) && !cur.sleeping) {
      const nextTid = setTimeout(spamLoop, cur.cfg.interval * 1000);
      zettsuTimers.set(tid, nextTid);
    }
  }

  const initialTid = setTimeout(spamLoop, state.cfg.interval * 1000);
  zettsuTimers.set(tid, initialTid);
}

async function fetchAllThreadsSafe(api) {
  if (!api || typeof api.getThreadList !== "function") {
    return [];
  }
  const merged = [];
  const seen = new Set();

  const tagsList = [["INBOX"], ["OTHER"], ["PENDING"]];
  for (const tags of tagsList) {
    try {
      const res = await api.getThreadList(100, null, tags);
      if (Array.isArray(res)) {
        for (const t of res) {
          if (t && t.threadID && !seen.has(String(t.threadID))) {
            seen.add(String(t.threadID));
            merged.push(t);
          }
        }
      }
    } catch (_) {}
  }

  return merged;
}

async function fetchGroupsList(api) {
  const arr = await fetchAllThreadsSafe(api);
  const groups = arr.filter((t) => {
    if (!t || !t.threadID) return false;
    if (typeof t.isGroup === "boolean") return t.isGroup;
    return Array.isArray(t.participantIDs) && t.participantIDs.length > 2;
  });

  return groups.map((g, idx) => ({
    index: idx + 1,
    threadID: String(g.threadID),
    name: String(g.name || g.threadName || `غروب بدون اسم (${g.threadID})`)
  }));
}

async function fetchPrivateContacts(api) {
  let botID = "";
  if (api && typeof api.getCurrentUserID === "function") {
    try {
      botID = String(api.getCurrentUserID() || "");
    } catch (_) {}
  }

  const savedMap = loadSavedDMContacts();
  const byUserID = new Map();

  for (const [uid, item] of Object.entries(savedMap)) {
    if (!uid || uid === botID) continue;
    byUserID.set(String(uid), {
      userID: String(uid),
      threadID: String(item.threadID || uid),
      name: String(item.name || `مستخدم ${uid}`).trim(),
      link: String(item.link || `https://www.facebook.com/profile.php?id=${uid}`).trim(),
      lastSeen: Number(item.lastSeen || 0)
    });
  }

  const allThreads = await fetchAllThreadsSafe(api);
  const privateThreads = allThreads.filter((t) => {
    if (!t || !t.threadID) return false;
    if (typeof t.isGroup === "boolean") return !t.isGroup;
    return !Array.isArray(t.participantIDs) || t.participantIDs.length <= 2;
  });

  for (const t of privateThreads) {
    const uid = String(t.threadID);
    if (!uid || uid === botID) continue;

    const prev = byUserID.get(uid);
    let displayName = String(t.name || t.threadName || (prev && prev.name) || "").trim();
    let profileLink = buildProfileLink(uid, t);
    if (prev && prev.link && !prev.link.includes("profile.php?id=")) {
      profileLink = prev.link;
    }

    if (!displayName || displayName.startsWith("مستخدم ")) {
      const infoMap = await getUserInfoAsync(api, uid);
      const u = infoMap && (infoMap[uid] || Object.values(infoMap)[0]);
      if (u) {
        const fetchedName = String(u.name || u.firstName || "").trim();
        if (fetchedName) displayName = fetchedName;
        if (u.profileUrl) profileLink = String(u.profileUrl).trim();
        else if (u.vanity) profileLink = `https://www.facebook.com/${String(u.vanity).trim()}`;
      }
    }

    if (!displayName) displayName = `مستخدم ${uid}`;

    const entry = {
      userID: uid,
      threadID: uid,
      name: displayName,
      link: profileLink,
      lastSeen: Number(t.lastMessageTimestamp || (prev && prev.lastSeen) || 0)
    };
    byUserID.set(uid, entry);
    savedMap[uid] = entry;
  }

  saveDMContacts(savedMap);

  const list = Array.from(byUserID.values()).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  return list.map((c, idx) => ({
    index: idx + 1,
    userID: c.userID,
    threadID: c.threadID,
    name: c.name,
    link: c.link
  }));
}

function extractUserIDFromTarget(rawTarget, contacts) {
  const cleaned = String(rawTarget || "").trim();
  if (/^\d+$/.test(cleaned)) {
    const num = parseInt(cleaned, 10);
    if (Array.isArray(contacts) && contacts.length) {
      const byIndex = contacts.find((c) => c.index === num);
      if (byIndex && cleaned.length <= 4) {
        return { contact: byIndex, userID: byIndex.userID, label: `${byIndex.index} — ${byIndex.name}` };
      }
    }
    return {
      contact: null,
      userID: cleaned,
      label: `حساب (${cleaned})`
    };
  }

  const idParamMatch = cleaned.match(/[?&]id=(\d+)/i);
  if (idParamMatch) {
    return {
      contact: null,
      userID: idParamMatch[1],
      label: `حساب (${idParamMatch[1]})`
    };
  }

  const fbPathMatch = cleaned.match(/(?:facebook\.com|fb\.com|m\.facebook\.com)\/([^/?#]+)/i);
  if (fbPathMatch && Array.isArray(contacts)) {
    const slug = fbPathMatch[1].toLowerCase();
    const matched = contacts.find((c) => c.link.toLowerCase().includes(`/${slug}`));
    if (matched) {
      return {
        contact: matched,
        userID: matched.userID,
        label: `${matched.index} — ${matched.name}`
      };
    }
  }

  return null;
}

async function handle({ api, event }) {
  if (!event) return null;

  // تسجيل أي رسالة خاصة واردة تلقائياً حتى لو لم تظهر في getThreadList
  await recordIncomingDM(api, event);

  if (!event.body || !event.threadID) return null;
  const text = String(event.body || "").trim();
  const lower = text.toLowerCase();
  const threadID = String(event.threadID);

// ===== أوامر التكرار (جحيم 1 / 2 / 3 / إيقاف) =====
const jaheemTimers = global.__jaheemTimers || (global.__jaheemTimers = new Map());

function stopJaheem(threadID) {
  const existing = jaheemTimers.get(String(threadID));
  if (existing) {
    clearInterval(existing);
    jaheemTimers.delete(String(threadID));
    return true;
  }
  return false;
}

function startJaheem(api, threadID, seconds, messageText) {
  const key = String(threadID);
  stopJaheem(key);
  const ms = seconds * 1000;
  const runOnce = async () => {
    try {
      await sendNawafeMessage(api, messageText, threadID);
    } catch (e) {
      // تجاهل أخطاء الإرسال المؤقتة
    }
  };
  runOnce();
  const timer = setInterval(runOnce, ms);
  jaheemTimers.set(key, timer);
}


// ===== عرض دليل الأوامر (v) وشرح أوامر التكرار (جحيم) =====
async function handleImperialHelpCommands(api, event, rawText) {
  const clean = String(rawText || "").trim();
  const threadID = event && event.threadID;
  if (!clean || !threadID) return false;
  const normalized = clean.toLowerCase().replace(/^\/+/, "");

  if (normalized === "v") {
    await api.sendMessage("📌 *دليل استخدام جميع الأوامر — 𝐈𝐌𝐏𝐄𝐑𝐈𝐔𝐌:*\n\n🔹 *أوامر التحريك والإدارة:*\n• `tyu` — تشغيل / استدعاء الأمر الأساسي\n• `tyu [النص]` — إرسال/تشغيل النص المحدد\n• `محراك` — فتح قائمة التحكم والغروبات\n• `end` — إيقاف العملية الجارية\n• `tyu كشف` — كشف الحالة الحالية\n• `tyu تجديد` — تجديد الحالة أو الجلسة\n\n🔥 *أوامر جحيم (التكرار):*\n• `جحيم 1 [النص]` — تكرار كل **60 ثانية**\n• `جحيم 2 [النص]` — تكرار كل **120 ثانية**\n• `جحيم 3 [النص]` — تكرار كل **300 ثانية**\n• `جحيم إيقاف` — إيقاف التكرار فوراً", threadID);
    return true;
  }

  if (normalized === "جحيم") {
    await api.sendMessage("🔥 *شرح أوامر جحيم (التكرار):*\n• `جحيم 1 [النص]` — يكرر النص كل **60 ثانية**\n• `جحيم 2 [النص]` — يكرر النص كل **120 ثانية**\n• `جحيم 3 [النص]` — يكرر النص كل **300 ثانية**\n• `جحيم إيقاف` — يوقف التكرار فوراً\n\nمثال:\n`جحيم 1 [النص] 60 ثانيه`", threadID);
    return true;
  }

  return false;
}

async function handleJaheemCommands(api, event, rawText) {
  const text = String(rawText || "").trim();
  const threadID = event.threadID;
  if (!text || !threadID) return false;

  if (/^جحيم\s+إيقاف$/i.test(text)) {
    const stopped = stopJaheem(threadID);
    await api.sendMessage(
      stopped ? "🛑 تم إيقاف التكرار بنجاح." : "ℹ️ لا يوجد تكرار نشط حالياً لإيقافه.",
      threadID
    );
    return true;
  }

  const match = text.match(/^جحيم\s+([123])\s+([\s\S]+)$/i);
  if (match) {
    const level = Number(match[1]);
    const payload = String(match[2] || "").trim();
    if (!payload) {
      await api.sendMessage("اكتب النص بعد الأمر، مثال: جحيم 1 مرحباً", threadID);
      return true;
    }
    const intervals = { 1: 60, 2: 120, 3: 300 };
    const sec = intervals[level];
    startJaheem(api, threadID, sec, payload);
    await api.sendMessage(
      `✅ تم تشغيل جحيم ${level} بفاصل زمني ${sec} ثانية.`,
      threadID
    );
    return true;
  }

  return false;
}

const cfg = loadConfig();

    if (await handleImperialHelpCommands(api, event, text)) return true;
  if (await handleJaheemCommands(api, event, text)) return true;
  if (zettsuPendingSelection.has(threadID)) {
    const pending = zettsuPendingSelection.get(threadID);
    const replyTo = event.messageReply ? String(event.messageReply.messageID) : null;
    if (replyTo === pending.messageID) {
      zettsuPendingSelection.delete(threadID);
      clearSmartSpamState(threadID);
      const parts = text.split(/\s+/);
      const seconds = parseInt(parts[0], 10);
      if (!isNaN(seconds) && seconds > 0 && seconds <= 3600) {
        cfg.interval = seconds;
        saveConfig(cfg);
        await api.sendMessage(`✅ تم تحديث وقت الفاصل الزمني إلى ${seconds} ثانية.`, threadID);
        return true;
      }
    }
  }

  // عرض قائمة الأشخاص الذين راسلوا البوت في الخاص: نوف
  if (lower === "نوف") {
    try {
      const contacts = await fetchPrivateContacts(api);
      if (!contacts.length) {
        await api.sendMessage("⚠️ لا يوجد أشخاص تواصلوا مع البوت في الخاص حالياً.", threadID);
        return true;
      }
      dmUsersCacheByRequester.set(threadID, contacts);
      const lines = contacts.map(
        (c) => `${c.index}. ${c.name}\n🔗 ${c.link}`
      );
      await api.sendMessage(
        "📩 قائمة الأشخاص في الخاص:\n\n" +
          lines.join("\n\n") +
          "\n\nللتكرار في خاص شخص:\nنوف [رقم الشخص] [النص] ت35",
        threadID
      );
    } catch (err) {
      await api.sendMessage(`❌ تعذر جلب قائمة الخاص: ${err.message || err}`, threadID);
    }
    return true;
  }

  // التكرار في خاص شخص محدد: نوف [رقم أو رابط] [النص] [اختياري: ت35 أو 35ث]
  const nofTargetMatch = text.match(/^نوف\s+(\S+)\s+([\s\S]+)$/i);
  if (nofTargetMatch) {
    let contacts = dmUsersCacheByRequester.get(threadID);
    if (!contacts || !contacts.length) {
      try {
        contacts = await fetchPrivateContacts(api);
        dmUsersCacheByRequester.set(threadID, contacts);
      } catch (_) {
        contacts = [];
      }
    }

    const resolvedTarget = extractUserIDFromTarget(nofTargetMatch[1], contacts);
    if (!resolvedTarget || !resolvedTarget.userID) {
      await api.sendMessage("⚠️ لم يتم التعرف على الشخص أو الرابط. اكتب: نوف لعرض القائمة.", threadID);
      return true;
    }

    const parsed = parseNawafePayload(nofTargetMatch[2], cfg.interval);
    if (!parsed.spamText) return true;

    cfg.decoration = parsed.spamText;
    cfg.spamText = parsed.spamText;
    cfg.interval = parsed.interval;
    saveConfig(cfg);

    const startMsg =
      buildSettingsCard(cfg, resolvedTarget.label) +
      "\n\n" +
      "⏤͟͟ ✠ 𝐈𝐌𝐏𝐄𝐑𝐈𝐔𝐌 ( التشغيل )\n\n" +
      "ᅠᅠᅠᅠᅠ 👑 🔁 [ 𝐈𝐌𝐏𝐄𝐑𝐈𝐔𝐌 ✬ تـم\n" +
      "تـشـغـيـل الـتـكـرار  سـيـتـوقـف الـتـكـرار تـلـقـائـيـاً بـعـد إرسـال 3 رسـائـل بـدون رد] 🔁 ⛓️\n\n" +
      "🟢 𝐒𝐓𝐀𝐓𝐔𝐒 : 𝐀𝐂𝐓𝐈𝐕𝐄 ✅";

    await sendNawafeMessage(api, startMsg, threadID);
    startSpamForThread(api, resolvedTarget.userID, cfg);
    return true;
  }

  // أمر عرض قائمة الغروبات للتحكم: محراك
  if (lower === "محراك") {
    try {
      const groups = await fetchGroupsList(api);
      if (!groups.length) {
        await sendNawafeMessage(api, "⚠️ لا توجد غروبات متاحة حالياً للبوت.", threadID);
        return true;
      }
      groupCacheByRequester.set(threadID, groups);
      const lines = groups.map((g) => `${g.index} — ${g.name}`);
      await sendNawafeMessage(api,
        "📋 قائمة الغروبات:\n\n" +
          lines.join("\n") +
          "\n\nاكتب:\ntyu [رقم الغروب] [النص] [اختياري: 40ث]",
        threadID
      );
    } catch (err) {
      await sendNawafeMessage(api, `❌ تعذر جلب قائمة الغروبات: ${err.message || err}`, threadID);
    }
    return true;
  }

  // أمر الإيقاف: end
  if (["end", "tyu نهايا"].includes(lower)) {
    if (zettsuTimers.has(threadID)) {
      clearTimeout(zettsuTimers.get(threadID));
      zettsuTimers.delete(threadID);
      zettsuPendingSelection.delete(threadID);

      const currentCfg = loadConfig();
      const stopMsg =
        buildSettingsCard(currentCfg) +
        "\n\n" +
        "⏤͟͟ ✠ 𝐈𝐌𝐏𝐄𝐑𝐈𝐔𝐌 ( الإيقاف )\n\n" +
        "ᅠᅠᅠᅠᅠ 👑 ⛓️ [ 𝐈𝐌𝐏𝐄𝐑𝐈𝐔𝐌 ✬ تـم إيقـاف الـتـكـرار بـنـجـاح ] ⛓️ 👑\n\n" +
        "🔴 𝐒𝐓𝐀𝐓𝐔𝐒 : 𝐃𝐄𝐀𝐂𝐓𝐈𝐕𝐀𝐓𝐄𝐃 ❌";

      await sendNawafeMessage(api, stopMsg, threadID);
      return true;
    } else {
      await sendNawafeMessage(api, "⚠️ لا توجد عملية إرسال مستمرة حالياً.", threadID);
      return true;
    }
  }

  // أمر الكشف: tyu كشف أو tyu
  if (lower === "tyu" || lower === "tyu كشف") {
    const kashfMsg =
      buildSettingsCard(cfg) +
      "\n\n" +
      "↩️ رد على هذه الرسالة واكتب عدد الثواني الجديدة (مثال: 5)";

    const info = await sendNawafeMessage(api, kashfMsg, threadID);
    if (info && info.messageID) {
      zettsuPendingSelection.set(threadID, { messageID: info.messageID });
    }
    return true;
  }

  // أمر التجديد: tyu تجديد <النص>
  const update = text.match(/^tyu\s+تجديد\s+([\s\S]+)$/i);
  if (update) {
    const parsed = parseNawafePayload(update[1], cfg.interval);
    cfg.decoration = parsed.spamText;
    cfg.spamText = parsed.spamText;
    cfg.interval = parsed.interval;
    saveConfig(cfg);
    await sendNawafeMessage(api, "تُمِـ تُغّ ـيّرَ آلَآيّبّـآدُهِ", threadID);
    return true;
  }

  // التشغيل على غروب مرقم من القائمة: tyu <رقم> <النص> [اختياري: 40ث]
  const groupTargetedMatch = text.match(/^tyu\s+(\d+)\s+([\s\S]+)$/i);
  if (groupTargetedMatch) {
    const groupNum = parseInt(groupTargetedMatch[1], 10);
    let groups = groupCacheByRequester.get(threadID);
    if (!groups || !groups.length) {
      try {
        groups = await fetchGroupsList(api);
        groupCacheByRequester.set(threadID, groups);
      } catch (err) {
        await sendNawafeMessage(api, `❌ تعذر جلب قائمة الغروبات: ${err.message || err}`, threadID);
        return true;
      }
    }

    const chosenGroup = groups.find((g) => g.index === groupNum);
    if (!chosenGroup) {
      await sendNawafeMessage(api,
        `⚠️ الغروب رقم (${groupNum}) غير موجود. اكتب: محراك لعرض القائمة أولاً.`,
        threadID
      );
      return true;
    }

    const parsed = parseNawafePayload(groupTargetedMatch[2], cfg.interval);
    if (!parsed.spamText) return true;

    cfg.decoration = parsed.spamText;
    cfg.spamText = parsed.spamText;
    cfg.interval = parsed.interval;
    saveConfig(cfg);

    const startMsg =
      buildSettingsCard(cfg, `${chosenGroup.index} — ${chosenGroup.name}`) +
      "\n\n" +
      "⏤͟͟ ✠ 𝐈𝐌𝐏𝐄𝐑𝐈𝐔𝐌 ( التشغيل )\n\n" +
      "ᅠᅠᅠᅠᅠ 👑 🔁 [ 𝐈𝐌𝐏𝐄𝐑𝐈𝐔𝐌 ✬ تـم\n" +
      "تـشـغـيـل الـتـكـرار  سـيـتـوقـف الـتـكـرار تـلـقـائـيـاً بـعـد إرسـال 3 رسـائـل بـدون رد] 🔁 ⛓️\n\n" +
      "🟢 𝐒𝐓𝐀𝐓𝐔𝐒 : 𝐀𝐂𝐓𝐈𝐕𝐄 ✅";

    await sendNawafeMessage(api, startMsg, threadID);
    startSpamForThread(api, chosenGroup.threadID, cfg);
    return true;
  }

  // التشغيل المباشر في المحادثة الحالية: tyu <النص> [اختياري: 35ث]
  const directMatch = text.match(/^tyu\s+([\s\S]+)$/i);
  if (directMatch) {
    const parsed = parseNawafePayload(directMatch[1], cfg.interval);
    if (!parsed.spamText) return true;

    if (zettsuTimers.has(threadID)) {
      await sendNawafeMessage(api, "⚠️ الوضع يعمل بالفعل في هذه المحادثة.", threadID);
      return true;
    }

    cfg.decoration = parsed.spamText;
    cfg.spamText = parsed.spamText;
    cfg.interval = parsed.interval;
    saveConfig(cfg);

    const startMsg =
      buildSettingsCard(cfg) +
      "\n\n" +
      "⏤͟͟ ✠ 𝐈𝐌𝐏𝐄𝐑𝐈𝐔𝐌 ( التشغيل )\n\n" +
      "ᅠᅠᅠᅠᅠ 👑 🔁 [ 𝐈𝐌𝐏𝐄𝐑𝐈𝐔𝐌 ✬ تـم\n" +
      "تـشـغـيـل الـتـكـرار  سـيـتـوقـف الـتـكـرار تـلـقـائـيـاً بـعـد إرسـال 3 رسـائـل بـدون رد] 🔁 ⛓️\n\n" +
      "🟢 𝐒𝐓𝐀𝐓𝐔𝐒 : 𝐀𝐂𝐓𝐈𝐕𝐄 ✅";

    await sendNawafeMessage(api, startMsg, threadID);
    startSpamForThread(api, threadID, cfg);
    return true;
  }

  return null;
}

module.exports = { handle, handleSmartUserMessage };
