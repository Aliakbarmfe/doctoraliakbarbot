import configData from "../api/config.json";
import personaPrompt from "../prompt/persona.txt";

const GEMINI_MODEL = "gemini-3.5-flash-lite";

// کلمات کلیدی فارسی و انگلیسی معادل دکتر یا بات
const TRIGGER_KEYWORDS = [
  "دکتر",
  "دکی",
  "دک",
  "بات",
  "ربات",
  "پزشک",
  "حکیم",
  "ریاضی دان",
  "ریاضیدان",
  "شیمی دان",
  "شیمیدان",
  "doctor",
  "doc",
  "dr",
  "bot",
  "robot",
  "medic",
  "physician",
  "chemist",
  "mathematician"
];

// کاراکترهای علائم نگارشی برای حذف در خروجی نهایی
const PUNCTUATION_REGEX = /[.,،؛:!?؟()\[\]{}"'«»\-–—…/\\@#$%^&*_+=~`|<>]/g;

function normalizeText(text = "") {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function shouldTriggerInGroup(text, isReplyToBot) {
  if (isReplyToBot) return true;
  const normalized = normalizeText(text);
  if (!normalized) return false;

  return TRIGGER_KEYWORDS.some((kw) => {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(^|[^a-zA-Z0-9\u0600-\u06FF])${escaped}([^a-zA-Z0-9\u0600-\u06FF]|$)`, "i");
    return regex.test(normalized);
  });
}

function cleanNoPunctuation(text = "") {
  return text
    .replace(PUNCTUATION_REGEX, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// استخراج لیست کلیدها از Variable یا Secret محیطی ورکر
function parseGeminiKeys(envValue) {
  if (!envValue) return [];

  if (Array.isArray(envValue)) {
    return envValue.map((k) => String(k).trim()).filter(Boolean);
  }

  const raw = String(envValue).trim();
  if (!raw) return [];

  if (raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((k) => String(k).trim()).filter(Boolean);
      }
    } catch {
      // ادامه به حالت رشته‌ای
    }
  }

  return raw
    .split(/[\n,]+/)
    .map((k) => k.trim())
    .filter(Boolean);
}

// ساخت لیست چرخشی شروع‌شده از یک ایندکس رندوم
function getRotatedKeys(keys) {
  if (!Array.isArray(keys) || keys.length === 0) return [];
  const startIndex = Math.floor(Math.random() * keys.length);
  const rotated = [];
  for (let i = 0; i < keys.length; i++) {
    rotated.push(keys[(startIndex + i) % keys.length]);
  }
  return rotated;
}

async function callGeminiWithRotation(userMessage, apiKeys, systemInstruction) {
  const orderedKeys = getRotatedKeys(apiKeys);
  if (orderedKeys.length === 0) {
    throw new Error("متغیر GEMINI_API_KEYS خالی یا تنظیم نشده است");
  }

  const errors = [];

  for (let i = 0; i < orderedKeys.length; i++) {
    const apiKey = orderedKeys[i];
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(
        apiKey
      )}`;

      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_instruction: {
            parts: [{ text: systemInstruction }]
          },
          contents: [
            {
              role: "user",
              parts: [{ text: userMessage }]
            }
          ],
          generationConfig: {
            temperature: 0.95,
            maxOutputTokens: 700
          },
          safetySettings: [
            { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
            { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
            { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
            { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }
          ]
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        let shortMsg = errText;
        try {
          const parsedErr = JSON.parse(errText);
          shortMsg = parsedErr?.error?.message || errText;
        } catch {
          // متن خام باقی می‌ماند
        }
        errors.push(`کلید ${i + 1} کد ${response.status} ${String(shortMsg).slice(0, 120)}`);
        continue;
      }

      const data = await response.json();
      const rawReply =
        data?.candidates?.[0]?.content?.parts
          ?.map((p) => p?.text || "")
          .join(" ")
          .trim() || "";

      if (!rawReply) {
        const blockReason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || "پاسخ خالی";
        errors.push(`کلید ${i + 1} بدون متن ${blockReason}`);
        continue;
      }

      return cleanNoPunctuation(rawReply);
    } catch (err) {
      errors.push(`کلید ${i + 1} خطای شبکه ${String(err?.message || err).slice(0, 120)}`);
    }
  }

  throw new Error(errors.join(" | ") || "همه کلیدها خطا دادند");
}

async function sendTelegramMessage(botToken, chatId, text, replyToMessageId = null) {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const payload = {
    chat_id: chatId,
    text: String(text || "خطای نامشخص").slice(0, 4000)
  };
  if (replyToMessageId) {
    payload.reply_to_message_id = replyToMessageId;
  }

  await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("Ali Akbar Telegram Bot Worker is running.", { status: 200 });
    }

    let chatId = null;
    let messageId = null;
    const botToken = configData?.telegramBotToken;

    try {
      const update = await request.json();
      const message = update?.message || update?.edited_message;
      if (!message || !message.text) {
        return new Response("OK", { status: 200 });
      }

      chatId = message.chat?.id;
      const chatType = message.chat?.type;
      messageId = message.message_id;
      const text = message.text;

      if (chatType === "private") {
        await sendTelegramMessage(
          botToken,
          chatId,
          "بات فقط توی گروه فعال است",
          messageId
        );
        return new Response("OK", { status: 200 });
      }

      if (chatType === "group" || chatType === "supergroup") {
        const botIdFromToken = Number(String(botToken || "").split(":")[0]);
        const isReplyToBot = Boolean(
          message.reply_to_message &&
            message.reply_to_message.from &&
            message.reply_to_message.from.id === botIdFromToken
        );

        if (!shouldTriggerInGroup(text, isReplyToBot)) {
          return new Response("Ignored", { status: 200 });
        }

        try {
          const apiKeys = parseGeminiKeys(env?.GEMINI_API_KEYS);
          const moodRoll = Math.random();
          const moodNote =
            moodRoll < 0.2
              ? "\nالان حوصله نداری و خیلی زود از کوره در می روی"
              : "";

          const finalSystemPrompt = `${personaPrompt}${moodNote}`;
          const replyText = await callGeminiWithRotation(text, apiKeys, finalSystemPrompt);

          await sendTelegramMessage(botToken, chatId, replyText, messageId);
        } catch (geminiErr) {
          const errorReport = cleanNoPunctuation(
            `ارور در جواب دادن بات ${String(geminiErr?.message || geminiErr)}`
          );
          await sendTelegramMessage(botToken, chatId, errorReport, messageId);
        }
      }

      return new Response("OK", { status: 200 });
    } catch (error) {
      if (botToken && chatId) {
        try {
          const fatalReport = cleanNoPunctuation(
            `ارور کل ورکر ${String(error?.message || error)}`
          );
          await sendTelegramMessage(botToken, chatId, fatalReport, messageId);
        } catch {
          // خطای ارسال پیام خطا
        }
      }
      return new Response("Error", { status: 500 });
    }
  }
};
