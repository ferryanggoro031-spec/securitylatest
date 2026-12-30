require("dotenv").config();
const TelegramBot = require("node-telegram-bot-api");

const bot = new TelegramBot(process.env.BOT_TOKEN, { polling: true });

console.log("Bot berjalan...");

// =======================
// ERROR HANDLER
// =======================
bot.on("polling_error", console.error);
process.on("unhandledRejection", console.error);
process.on("uncaughtException", console.error);

// =======================
// CONFIG
// =======================
const OWNER_ID = 1388479642;

let ANTI_LINK = true;
let ANTI_SPAM = true;
let ANTI_FORWARD = true;
let ANTI_TAG = true;

let DEFAULT_MUTE_DURATION = 5600;

const SPAM_LIMIT = 5;
const TIME_WINDOW = 5000;
const MIN_MUTE_DURATION = 30;

// Mute ke-10 = permanen (tidak di-kick)
const MUTE_LIMIT = 10;

const PROMO_CHANNEL = "https://t.me/seducteasech";

// Blacklist kata bawaan (berlaku di semua grup) — admin & owner tetap bisa
const DEFAULT_BLACKLIST_WORDS = ["vcs", "vc", "colmek", "omek", "bokep", "bkp", "okep", "sange", "ange", "vgk"];

// Blacklist tambahan dari command .blacklist — per grup
const customBlacklist = {};

const userMessages = {};

// Simpan ID pesan welcome & peringatan terakhir per grup
let lastWelcomeMessage = {};
const lastWarningMessage = {};

// Mutex agar welcome tidak dikirim bersamaan
let welcomeLock = {};

// Simpan jumlah warn per user per grup
const warnCount = {};

// Simpan jumlah mute per user per grup
const muteCount = {};

// Cache status admin per grup (tahan 5 menit agar kebal timeout API)
const adminCache = {};
const ADMIN_CACHE_TTL = 5 * 60 * 1000;

// =======================
// DATABASE (OPSIONAL)
// =======================
let pool = null;

if (process.env.DATABASE_URL) {
  const { Pool } = require("pg");
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  });
}

(async () => {

  if (!pool) {
    console.log("⚠️ DATABASE_URL tidak ditemukan — data hanya tersimpan di memori.");
    return;
  }

  try {

    await pool.query(`
      CREATE TABLE IF NOT EXISTS blacklist_words (
        chat_id BIGINT NOT NULL,
        word TEXT NOT NULL,
        PRIMARY KEY (chat_id, word)
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS mute_counts (
        chat_id BIGINT NOT NULL,
        user_id BIGINT NOT NULL,
        count INT NOT NULL DEFAULT 0,
        PRIMARY KEY (chat_id, user_id)
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS welcome_messages (
        chat_id BIGINT PRIMARY KEY,
        message_id BIGINT NOT NULL
      );
    `);

    const res = await pool.query("SELECT chat_id, word FROM blacklist_words");

    res.rows.forEach(r => {
      const key = String(r.chat_id);
      if (!customBlacklist[key]) customBlacklist[key] = new Set();
      customBlacklist[key].add(r.word);
    });

    const mc = await pool.query("SELECT chat_id, user_id, count FROM mute_counts");

    mc.rows.forEach(r => {
      const c = String(r.chat_id);
      if (!muteCount[c]) muteCount[c] = {};
      muteCount[c][String(r.user_id)] = r.count;
    });

    const wm = await pool.query("SELECT chat_id, message_id FROM welcome_messages");
    wm.rows.forEach(r => {
      lastWelcomeMessage[String(r.chat_id)] = Number(r.message_id);
    });

    console.log(`✅ Dimuat dari database (${res.rows.length} kata, ${mc.rows.length} data mute)`);

  } catch (err) {
    console.error("DB error:", err.message);
  }

})();

// =======================
// HELPER: CEK OWNER / ADMIN / ANONYMOUS ADMIN
// =======================
async function isUserExempt(chatId, msg) {
  if (!msg) return false;

  // 1. Jika mengirim atas nama grup itu sendiri (Anonymous Admin) atau dari channel tertaut
  if (msg.sender_chat && (msg.sender_chat.id === chatId || msg.sender_chat.type === "channel")) {
    return true;
  }

  if (!msg.from) return false;
  const userId = msg.from.id;

  // 2. Owner bot & akun sistem GroupAnonymousBot (1087968824) selalu kebal
  if (userId === OWNER_ID || userId === 1087968824) {
    return true;
  }

  // 3. Cek cache status admin
  const cacheKey = `${chatId}_${userId}`;
  const cached = adminCache[cacheKey];
  if (cached && Date.now() - cached.time < ADMIN_CACHE_TTL) {
    return cached.isAdmin;
  }

  // 4. Cek langsung ke Telegram API
  try {
    const member = await bot.getChatMember(chatId, userId);
    const statusAdmin = ["administrator", "creator"].includes(member.status);
    adminCache[cacheKey] = { isAdmin: statusAdmin, time: Date.now() };
    return statusAdmin;
  } catch (err) {
    // Jika API timeout, kembalikan status cache terakhir (jika pernah admin, tetap dianggap admin)
    if (cached) return cached.isAdmin;
    return false;
  }
}

// =======================
// ESCAPE MARKDOWN
// =======================
function escapeMarkdown(text) {
  if (!text) return "";
  return text.replace(/[_*[\]()~`>#+\-=|{}.!]/g, "\\$&");
}

// =======================
// FORMAT WAKTU WIB
// =======================
function formatDateTime(timestamp) {
  const date = new Date(timestamp);
  return date.toLocaleString("id-ID", {
    timeZone: "Asia/Jakarta",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
}

// =======================
// HELPER DETEKSI PELANGGARAN
// =======================
function isForwardedMessage(msg) {
  return Boolean(
    msg.forward_origin ||
    msg.forward_from ||
    msg.forward_from_chat ||
    msg.forward_sender_name ||
    msg.forward_date ||
    msg.via_bot
  );
}

function containsLink(msg, contentText) {
  const entities = [...(msg.entities || []), ...(msg.caption_entities || [])];
  const hasEntityLink = entities.some(e => e.type === "url" || e.type === "text_link");
  if (hasEntityLink) return true;

  if (!contentText) return false;
  const linkRegex = /(https?:\/\/|t\.me\/|telegram\.me\/|www\.|[a-z0-9-]+\.(com|net|org|id|xyz|online|site|me|co|io|gg|ly|to)\b)/i;
  return linkRegex.test(contentText);
}

function containsTagOrMention(msg, contentText) {
  const entities = [...(msg.entities || []), ...(msg.caption_entities || [])];
  const hasMentionEntity = entities.some(e => e.type === "mention" || e.type === "text_mention");
  if (hasMentionEntity) return true;

  if (!contentText) return false;
  return /(^|\s)@[a-zA-Z0-9_]{3,}/i.test(contentText);
}

function findBlacklistedWord(contentText, allWords) {
  if (!contentText) return null;
  const textLower = contentText.toLowerCase();
  const normalized = textLower.replace(/[^a-z0-9]/g, "");

  return allWords.find(word => {
    const cleanWord = word.toLowerCase().trim();
    if (!cleanWord) return false;

    if (cleanWord.length <= 3) {
      const wordRegex = new RegExp(`\\b${cleanWord.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
      return wordRegex.test(textLower);
    }

    return textLower.includes(cleanWord) || normalized.includes(cleanWord);
  });
}

// =======================
// HAPUS PESAN SISTEM OTOMATIS
// =======================
bot.on("message", async (msg) => {

  if (msg.chat.type === "private") return;

  const chatId = msg.chat.id;

  if (
    msg.new_chat_members ||
    msg.left_chat_member ||
    msg.new_chat_title ||
    msg.new_chat_photo ||
    msg.delete_chat_photo ||
    msg.pinned_message ||
    msg.group_chat_created ||
    msg.supergroup_chat_created ||
    msg.channel_chat_created
  ) {
    try {
      await bot.deleteMessage(chatId, msg.message_id);
    } catch {}
  }

});

// =======================
// WELCOME MESSAGE
// =======================
bot.on("message", async (msg) => {

  if (!msg.new_chat_members) return;

  const chatId = msg.chat.id;

  while (welcomeLock[chatId]) {
    await new Promise(resolve => setTimeout(resolve, 300));
  }

  welcomeLock[chatId] = true;

  try {

    const groupName = escapeMarkdown(msg.chat.title);

    for (const member of msg.new_chat_members) {
      if (member.is_bot) continue;

      const name = escapeMarkdown(member.first_name);

      const mentionUser = member.username
        ? `@${escapeMarkdown(member.username)}`
        : `[${name}](tg://user?id=${member.id})`;

      let prevMsgId = lastWelcomeMessage[chatId];
      if (!prevMsgId && pool) {
        try {
          const res = await pool.query(
            "SELECT message_id FROM welcome_messages WHERE chat_id=$1",
            [chatId]
          );
          if (res.rows.length > 0) {
            prevMsgId = Number(res.rows[0].message_id);
          }
        } catch {}
      }

      if (prevMsgId) {
        try {
          await bot.deleteMessage(chatId, prevMsgId);
        } catch {}
        lastWelcomeMessage[chatId] = null;
      }

      const sent = await bot.sendMessage(
        chatId,
`𝐖𝐞𝐥𝐜𝐨𝐦𝐞 ${name} 𝐓𝐨 ${groupName}
User: ${mentionUser}
ID: ${member.id}
JANGAN SPAM, TAG & KIRIM LINK SEMBARANGAN`,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "ASUPAN FREE",
                  url: PROMO_CHANNEL
                }
              ]
            ]
          }
        }
      );

      lastWelcomeMessage[chatId] = sent.message_id;

      if (pool) {
        try {
          await pool.query(
            `INSERT INTO welcome_messages (chat_id, message_id) VALUES ($1, $2)
             ON CONFLICT (chat_id) DO UPDATE SET message_id = $2`,
            [chatId, sent.message_id]
          );
        } catch {}
      }

    }

  } finally {
    welcomeLock[chatId] = false;
  }

});

// =======================
// CORE MODERATION CHECK (Pesan Baru & Pesan Edit)
// =======================
async function checkAndModerateMessage(msg, isEdit = false) {
  if (!msg || msg.chat.type === "private") return;
  if (!msg.from && !msg.sender_chat) return;

  if (
    msg.new_chat_members ||
    msg.left_chat_member ||
    msg.new_chat_title ||
    msg.new_chat_photo ||
    msg.delete_chat_photo ||
    msg.pinned_message
  ) {
    return;
  }

  const chatId = msg.chat.id;
  const now = Date.now();
  const contentText = msg.text || msg.caption || "";

  try {
    // Owner, Admin, dan Anonymous Admin bebas dari semua batasan
    if (await isUserExempt(chatId, msg)) return;

    const userId = msg.from.id;

    // 1. ANTI FORWARD
    if (!isEdit && ANTI_FORWARD && isForwardedMessage(msg)) {
      try { await bot.deleteMessage(chatId, msg.message_id); } catch {}
      await muteUser(chatId, userId, msg, "Meneruskan pesan (forward) tidak diperbolehkan.");
      return;
    }

    // 2. ANTI LINK
    if (ANTI_LINK && containsLink(msg, contentText)) {
      try { await bot.deleteMessage(chatId, msg.message_id); } catch {}
      await muteUser(chatId, userId, msg, "Mengirim link tidak diperbolehkan.");
      return;
    }

    // 3. ANTI TAG / MENTION
    if (ANTI_TAG && containsTagOrMention(msg, contentText)) {
      try { await bot.deleteMessage(chatId, msg.message_id); } catch {}
      await muteUser(chatId, userId, msg, "Menandai (tag/mention) pengguna tidak diperbolehkan.");
      return;
    }

    // 4. BLACKLIST KATA
    if (contentText) {
      const chatWords = customBlacklist[chatId] ? [...customBlacklist[chatId]] : [];
      const allWords = [...DEFAULT_BLACKLIST_WORDS, ...chatWords];
      const foundWord = findBlacklistedWord(contentText, allWords);

      if (foundWord) {
        try { await bot.deleteMessage(chatId, msg.message_id); } catch {}
        await muteUser(chatId, userId, msg, "Mengirim kata terlarang.");
        return;
      }
    }

    // 5. ANTI SPAM (khusus pesan baru)
    if (!isEdit && ANTI_SPAM) {
      const spamKey = `${chatId}_${userId}`;

      if (!userMessages[spamKey]) {
        userMessages[spamKey] = [];
      }

      userMessages[spamKey].push(now);

      userMessages[spamKey] = userMessages[spamKey].filter(
        (time) => now - time < TIME_WINDOW
      );

      if (userMessages[spamKey].length > SPAM_LIMIT) {
        userMessages[spamKey] = [];
        try { await bot.deleteMessage(chatId, msg.message_id); } catch {}
        await muteUser(chatId, userId, msg, "Terlalu banyak pesan (spam).");
      }
    }
  } catch (err) {
    console.log("ERROR:", err.response?.body || err.message);
  }
}

bot.on("message", (msg) => checkAndModerateMessage(msg, false));
bot.on("edited_message", (msg) => checkAndModerateMessage(msg, true));

// =======================
// HELPER: COUNTER MUTE
// =======================
async function addMuteCount(chatId, userId) {

  if (!muteCount[chatId]) muteCount[chatId] = {};
  muteCount[chatId][userId] = (muteCount[chatId][userId] || 0) + 1;

  const count = muteCount[chatId][userId];

  if (pool) {
    try {
      await pool.query(
        `INSERT INTO mute_counts (chat_id, user_id, count) VALUES ($1, $2, $3)
         ON CONFLICT (chat_id, user_id) DO UPDATE SET count = $3`,
        [chatId, userId, count]
      );
    } catch (err) {
      console.error("DB mute_counts error:", err.message);
    }
  }

  return count;
}

async function resetMuteCount(chatId, userId) {

  if (muteCount[chatId]) delete muteCount[chatId][userId];

  if (pool) {
    try {
      await pool.query(
        "DELETE FROM mute_counts WHERE chat_id=$1 AND user_id=$2",
        [chatId, userId]
      );
    } catch (err) {
      console.error("DB reset mute_counts error:", err.message);
    }
  }
}

// =======================
// MUTE FUNCTION
// =======================
async function muteUser(chatId, userId, msg, reason, customDuration, permanent = false) {

  // Pengaman ganda: jangan pernah mute owner/admin
  if (await isUserExempt(chatId, msg)) return;

  const duration = customDuration || DEFAULT_MUTE_DURATION;
  let finalReason = reason;
  let count = 0;

  if (!permanent) {
    count = await addMuteCount(chatId, userId);

    if (count >= MUTE_LIMIT) {
      permanent = true;
      finalReason = `Sudah dimute ${MUTE_LIMIT}x. Pelanggaran terakhir: ${reason}`;
      await resetMuteCount(chatId, userId);
    }
  }

  const permissions = {
    can_send_messages: false,
    can_send_audios: false,
    can_send_documents: false,
    can_send_photos: false,
    can_send_videos: false,
    can_send_video_notes: false,
    can_send_voice_notes: false,
    can_send_polls: false,
    can_send_other_messages: false,
    can_add_web_page_previews: false,
  };

  const name = escapeMarkdown(msg.from.first_name);
  let text;

  if (permanent) {

    await bot.restrictChatMember(chatId, userId, { permissions });

    text =
`🚫 *PERINGATAN MODERASI*
\`\`\`
User  : ${name}
Muted : PERMANEN
Alasan: ${finalReason}
\`\`\``;

  } else {

    const until = Math.floor(Date.now() / 1000) + duration;

    await bot.restrictChatMember(chatId, userId, {
      permissions,
      until_date: until
    });

    text =
`🚫 *PERINGATAN MODERASI*
\`\`\`
User  : ${name}
Muted : ${duration} detik
Sampai: ${formatDateTime(until * 1000)}
Alasan: ${finalReason}
Mute  : ${count}/${MUTE_LIMIT} (ke-${MUTE_LIMIT} = permanen)
\`\`\``;
  }

  try {
    if (lastWarningMessage[chatId]) {
      await bot.deleteMessage(chatId, lastWarningMessage[chatId]);
      lastWarningMessage[chatId] = null;
    }
  } catch {}

  const sent = await bot.sendMessage(chatId, text, { parse_mode: "Markdown" });
  lastWarningMessage[chatId] = sent.message_id;

}

// =======================
// COMMAND .vip
// =======================
bot.onText(/^\.vip$/, async (msg) => {

  const chatId = msg.chat.id;

  if (!(await isUserExempt(chatId, msg))) {
    return bot.sendMessage(chatId, "❌ Hanya admin.");
  }

  try { await bot.deleteMessage(chatId, msg.message_id); } catch {}

  bot.sendMessage(chatId,
`𝙑𝙡𝙋 𝙂𝙍𝙐𝙋 𝙎𝙀𝘿𝙐𝘾𝙏𝙀𝘼𝙎𝙀

𝟷𝟶.𝟶𝟶𝟶+ ᴋᴏɴᴛᴇɴ
ɪɴᴄʟᴜᴅᴇ ᴘʀᴇᴍɪᴜᴍ ᴠɪᴅᴇᴏ
- ᴏᴍᴇᴛᴠ
- sᴍᴘ / sᴍᴀ
- ʙᴏᴡᴄɪʟ
- ᴀʟʟ ᴛᴀʟᴇɴᴛ/ᴛɪᴋᴛᴏᴋᴇʀ/sᴇʟᴇʙɢʀ ғᴜʟʟᴘᴀᴄᴋ
- ᴊᴇᴘᴀɴɢ
- ʙᴀʀᴀᴛ
- ᴋᴏʟᴇᴋsɪ ᴊɪʟʙᴀʙ
- ᴅʟʟ.

ᴜᴘᴅᴀᴛᴇ 𝟸𝟺/𝟽 ᴘʟᴀʏ ᴠɪᴅᴇᴏ ᴛᴀɴᴘᴀ ʟɪɴᴋ

ONLY 25K

ᴍɪɴᴀᴛ ᴄʜᴀᴛ ᴀᴅᴍɪɴ @mieayampangsit18

testi @testivipseductease`
  );

});

// =======================
// COMMAND .vippromo
// =======================
bot.onText(/^\.vippromo$/, async (msg) => {

  const chatId = msg.chat.id;

  if (!(await isUserExempt(chatId, msg))) {
    return bot.sendMessage(chatId, "❌ Hanya admin.");
  }

  try { await bot.deleteMessage(chatId, msg.message_id); } catch {}

  bot.sendMessage(chatId,
`🔥 𝙋𝙍𝙊𝙈𝙊 𝘼𝙆𝙃𝙄𝙍 𝙏𝘼𝙃𝙐𝙉 𝙑𝙡𝙋 𝙎𝙀𝘿𝙐𝘾𝙏𝙀𝘼𝙎𝙀 🔥

𝟷𝟶.𝟶𝟶𝟶+ ᴋᴏɴᴛᴇɴ ᴀʟʟ ᴋᴀᴛᴇɢᴏʀɪ
ᴜᴘᴅᴀᴛᴇ 𝟸𝟺/𝟽 ᴘʟᴀʏ ᴠɪᴅᴇᴏ ᴛᴀɴᴘᴀ ʟɪɴᴋ

💸 𝟓𝟎𝐊 ➔ 𝐎𝐍𝐋𝐘 𝟐𝟓𝐊 💸
(ᴋʜᴜsᴜs ᴀᴋʜɪʀ ᴛᴀʜᴜɴ • ᴀᴋsᴇs sᴇʟᴀᴍᴀɴʏᴀ)

ʙᴜʀᴜᴀɴ ᴅᴀʜ ᴅɪ sɪᴋᴀᴛ !

ʟᴀɴɢsᴜɴɢ ᴄʜᴀᴛ @mieayampangsit18
ᴛᴇsᴛɪ @testivipseductease`
  );

});

// =======================
// COMMAND .warn
// =======================
bot.onText(/^\.warn$/, async (msg) => {

  const chatId = msg.chat.id;
  const callerId = msg.from.id;

  if (!(await isUserExempt(chatId, msg))) {
    return bot.sendMessage(chatId, "❌ Hanya admin.");
  }

  if (!msg.reply_to_message) {
    return bot.sendMessage(chatId, "⚠️ Reply pesan user yang ingin diberi warn.");
  }

  if (await isUserExempt(chatId, msg.reply_to_message)) {
    return bot.sendMessage(chatId, "❌ Tidak bisa warn owner atau admin.");
  }

  const targetId = msg.reply_to_message.from.id;

  try { await bot.deleteMessage(chatId, msg.message_id); } catch {}
  try { await bot.deleteMessage(chatId, msg.reply_to_message.message_id); } catch {}

  if (!warnCount[chatId]) warnCount[chatId] = {};
  if (!warnCount[chatId][targetId]) warnCount[chatId][targetId] = 0;

  warnCount[chatId][targetId]++;
  const warn = warnCount[chatId][targetId];

  if (warn === 1) {

    await muteUser(
      chatId,
      targetId,
      msg.reply_to_message,
      "Warn 1 — hati-hati!",
      30
    );

  } else if (warn === 2) {

    await muteUser(
      chatId,
      targetId,
      msg.reply_to_message,
      "Warn 2 — sekali lagi akan mute permanen!",
      DEFAULT_MUTE_DURATION
    );

  } else if (warn >= 3) {

    warnCount[chatId][targetId] = 0;

    await muteUser(
      chatId,
      targetId,
      msg.reply_to_message,
      "Warn 3 — telah melanggar rules, di-mute permanen.",
      null,
      true
    );

  }

});

// =======================
// COMMAND .setmute
// =======================
bot.onText(/^\.setmute (\d+)$/, async (msg, match) => {

  const chatId = msg.chat.id;

  if (!(await isUserExempt(chatId, msg))) {
    return bot.sendMessage(chatId, "❌ Hanya admin.");
  }

  let duration = parseInt(match[1]);

  if (duration < MIN_MUTE_DURATION) {
    return bot.sendMessage(chatId, `❌ Durasi minimum ${MIN_MUTE_DURATION} detik.`);
  }

  DEFAULT_MUTE_DURATION = duration;

  bot.sendMessage(chatId, `✅ Durasi mute default diubah menjadi *${DEFAULT_MUTE_DURATION} detik*`, {
    parse_mode: "Markdown"
  });

});

// =======================
// COMMAND .mute (dengan alasan custom)
// Format: .mute <detik> <alasan>
// =======================
bot.onText(/^\.mute (\d+)(?:\s+(.+))?$/, async (msg, match) => {

  const chatId = msg.chat.id;

  if (!(await isUserExempt(chatId, msg))) {
    return bot.sendMessage(chatId, "❌ Hanya admin.");
  }

  if (!msg.reply_to_message) {
    return bot.sendMessage(chatId, "⚠️ Reply pesan user yang ingin dimute.");
  }

  if (await isUserExempt(chatId, msg.reply_to_message)) {
    return bot.sendMessage(chatId, "❌ Tidak bisa mute owner atau admin.");
  }

  const targetId = msg.reply_to_message.from.id;

  let duration = parseInt(match[1]);
  const alasan = match[2] ? match[2].trim() : "Mute manual oleh admin.";

  if (duration < MIN_MUTE_DURATION) {
    await bot.sendMessage(chatId, `⚠️ Durasi minimum ${MIN_MUTE_DURATION} detik, otomatis diset ${MIN_MUTE_DURATION} detik.`);
    duration = MIN_MUTE_DURATION;
  }

  try { await bot.deleteMessage(chatId, msg.message_id); } catch {}
  try { await bot.deleteMessage(chatId, msg.reply_to_message.message_id); } catch {}

  await muteUser(
    chatId,
    targetId,
    msg.reply_to_message,
    alasan,
    duration
  );

});

// =======================
// COMMAND .kick
// =======================
bot.onText(/^\.kick$/, async (msg) => {

  const chatId = msg.chat.id;

  if (!(await isUserExempt(chatId, msg))) {
    return bot.sendMessage(chatId, "❌ Hanya admin.");
  }

  if (!msg.reply_to_message) {
    return bot.sendMessage(chatId, "⚠️ Reply pesan user yang ingin di-kick.");
  }

  if (await isUserExempt(chatId, msg.reply_to_message)) {
    return bot.sendMessage(chatId, "❌ Tidak bisa kick owner atau admin.");
  }

  const targetId = msg.reply_to_message.from.id;
  const name = escapeMarkdown(msg.reply_to_message.from.first_name);

  await bot.banChatMember(chatId, targetId);
  await bot.unbanChatMember(chatId, targetId);

  bot.sendMessage(
    chatId,
`✅ *KICK BERHASIL*
\`\`\`
User  : ${name}
Status: Telah dikeluarkan dari grup
\`\`\``,
    { parse_mode: "Markdown" }
  );

});

// =======================
// HELPER: CEK ADMIN UNTUK COMMAND BLACKLIST
// =======================
async function isGroupAdmin(msg) {
  if (msg.chat.type === "private") return false;
  return await isUserExempt(msg.chat.id, msg);
}

function parseWords(input) {
  return [...new Set(
    input
      .split(",")
      .map(w => w.trim().toLowerCase())
      .filter(w => w.length > 0)
  )];
}

// =======================
// COMMAND .blacklist
// =======================
bot.onText(/^\.blacklist\s+(.+)$/i, async (msg, match) => {

  const chatId = msg.chat.id;

  if (msg.chat.type === "private") return;

  if (!(await isGroupAdmin(msg))) {
    return bot.sendMessage(chatId, "❌ Hanya admin.");
  }

  const words = parseWords(match[1]);

  if (words.length === 0) {
    return bot.sendMessage(chatId, "⚠️ Format: .blacklist <kata>\nContoh: .blacklist babi");
  }

  try { await bot.deleteMessage(chatId, msg.message_id); } catch {}

  if (!customBlacklist[chatId]) customBlacklist[chatId] = new Set();

  const added = [];
  const skipped = [];

  for (const word of words) {

    if (DEFAULT_BLACKLIST_WORDS.includes(word) || customBlacklist[chatId].has(word)) {
      skipped.push(word);
      continue;
    }

    customBlacklist[chatId].add(word);
    added.push(word);

    if (pool) {
      try {
        await pool.query(
          "INSERT INTO blacklist_words (chat_id, word) VALUES ($1, $2) ON CONFLICT DO NOTHING",
          [chatId, word]
        );
      } catch (err) {
        console.error("DB insert blacklist error:", err.message);
      }
    }

  }

  let text = "";
  if (added.length > 0) text += `✅ Ditambahkan ke blacklist: ${added.join(", ")}\n`;
  if (skipped.length > 0) text += `ℹ️ Sudah ada di blacklist: ${skipped.join(", ")}`;

  bot.sendMessage(chatId, text.trim());

});

// =======================
// COMMAND .unblacklist
// =======================
bot.onText(/^\.unblacklist\s+(.+)$/i, async (msg, match) => {

  const chatId = msg.chat.id;

  if (msg.chat.type === "private") return;

  if (!(await isGroupAdmin(msg))) {
    return bot.sendMessage(chatId, "❌ Hanya admin.");
  }

  const words = parseWords(match[1]);

  try { await bot.deleteMessage(chatId, msg.message_id); } catch {}

  const removed = [];
  const notFound = [];

  for (const word of words) {

    if (DEFAULT_BLACKLIST_WORDS.includes(word)) {
      notFound.push(`${word} (kata bawaan, tidak bisa dihapus lewat command)`);
      continue;
    }

    if (customBlacklist[chatId] && customBlacklist[chatId].delete(word)) {

      removed.push(word);

      if (pool) {
        try {
          await pool.query(
            "DELETE FROM blacklist_words WHERE chat_id=$1 AND word=$2",
            [chatId, word]
          );
        } catch (err) {
          console.error("DB delete blacklist error:", err.message);
        }
      }

    } else {
      notFound.push(word);
    }

  }

  let text = "";
  if (removed.length > 0) text += `✅ Dihapus dari blacklist: ${removed.join(", ")}\n`;
  if (notFound.length > 0) text += `❌ Tidak ditemukan: ${notFound.join(", ")}`;

  bot.sendMessage(chatId, text.trim());

});

// =======================
// COMMAND .listblacklist
// =======================
bot.onText(/^\.listblacklist$/i, async (msg) => {

  const chatId = msg.chat.id;

  if (msg.chat.type === "private") return;

  if (!(await isGroupAdmin(msg))) {
    return bot.sendMessage(chatId, "❌ Hanya admin.");
  }

  try { await bot.deleteMessage(chatId, msg.message_id); } catch {}

  const custom = customBlacklist[chatId] ? [...customBlacklist[chatId]] : [];

  const text =
`📋 Daftar Blacklist

Bawaan (${DEFAULT_BLACKLIST_WORDS.length}):
${DEFAULT_BLACKLIST_WORDS.join(", ")}

Tambahan grup ini (${custom.length}):
${custom.length > 0 ? custom.join(", ") : "-"}`;

  bot.sendMessage(chatId, text);

});
