import express, { Request, Response } from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { telegramManager } from "./src/server/telegramService";
import { db } from "./src/server/database";
import { ArabicNormalizerTS, KeywordMatcherTS } from "./src/server/matcher";

export { ArabicNormalizerTS, KeywordMatcherTS };

function resolveAccountId(req: Request): number {
  const raw =
    req.headers["x-account-id"] ??
    req.query.account_id ??
    (req.body && typeof req.body === "object" ? req.body.account_id : undefined);

  if (raw !== undefined && raw !== null && raw !== "") {
    const parsed = Number(raw);
    if (!Number.isNaN(parsed) && db.hasAccount(parsed)) {
      return parsed;
    }
  }
  return db.getDefaultAccountId();
}

function buildAccountSummary(accountId: number) {
  const rec = db.getAccountRecord(accountId);
  const tg = telegramManager.getService(accountId);
  const metrics = db.getMetrics(accountId);
  const keywords = db.getKeywords(accountId);
  const recipients = db.getRecipients(accountId);
  const groups = db.getMonitoredGroups(accountId);
  const settings = db.getSettings(accountId);
  const sessionExists = tg.hasSession() || tg.isConnected;

  return {
    id: rec.id,
    label: rec.label,
    status: tg.isConnected && tg.isRunning ? "RUNNING" : tg.lastError && !tg.isConnected ? "ERROR" : "STOPPED",
    is_connected: tg.isConnected,
    is_running: tg.isRunning,
    session_exists: sessionExists,
    account: tg.account || tg.getCachedAccountProfile(),
    monitor_mode: settings.monitor_mode,
    active_keywords_count: keywords.filter((k) => k.enabled).length,
    active_recipients_count: recipients.filter((r) => r.enabled).length,
    monitored_groups_count: groups.filter((g) => g.is_monitored).length,
    total_forwards_successful: metrics.total_forwards_successful,
    last_error: tg.lastError,
    created_at: rec.created_at,
  };
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // Connect real-time incoming MTProto message handler (Account-Isolated)
  telegramManager.setOnIncomingMessage(async (data) => {
    const accountId = data.accountId;
    const tg = telegramManager.getService(accountId);
    if (!tg.isRunning) return;

    const settings = db.getSettings(accountId);
    const groups = db.getMonitoredGroups(accountId);
    const chatIdStr = String(data.chatId);
    const bareChatId = chatIdStr.replace(/^-100|-/, "");
    const grp = groups.find((g) => {
      const gStr = String(g.chat_id);
      const gBare = gStr.replace(/^-100|-/, "");
      return gStr === chatIdStr || gBare === bareChatId;
    });

    if (grp && grp.title && (!data.chatTitle || data.chatTitle === "مجموعة تيليجرام")) {
      data.chatTitle = grp.title;
    }

    if (settings.monitor_mode === "SELECTED") {
      if (!grp || !grp.is_monitored) {
        console.log(`[Account #${accountId}] Skipped unmonitored group (Mode: SELECTED): ${data.chatTitle}`);
        return;
      }
    } else {
      if (grp && grp.is_monitored === false) {
        console.log(`[Account #${accountId}] Skipped disabled group (Mode: ALL): ${data.chatTitle}`);
        return;
      }
    }

    const keywords = db.getKeywords(accountId);
    const activeKws = keywords.filter((k) => k.enabled).map((k) => k.keyword);
    const matchResult = KeywordMatcherTS.matchMessage(data.text, activeKws);

    db.recordGroupMessage(data.chatId, data.chatTitle, matchResult.isMatch, accountId);

    console.log(`[Account #${accountId} Keyword Evaluation] Group: "${data.chatTitle}" | Sender: "${data.senderName}" | Match: ${matchResult.isMatch} [${matchResult.matched.join(", ")}]`);

    if (!matchResult.isMatch) return;

    matchResult.matched.forEach((kw) => {
      db.incrementKeywordMatch(kw, accountId);
    });

    const activeRecipients = db.getRecipients(accountId).filter((r) => r.enabled);
    if (activeRecipients.length === 0) {
      console.warn(`[Account #${accountId}] Message matched [${matchResult.matched.join(", ")}] but no active recipients enabled.`);
    }

    for (const rec of activeRecipients) {
      const dedupKey = `${accountId}:${data.chatId}:${data.messageId}:${rec.username}`;
      if (db.isDuplicate(dedupKey, accountId)) {
        continue;
      }

      db.addDedupKey(dedupKey, accountId);

      const forwardRes = await tg.forwardMessage(rec.username, data.chatId, data.messageId, data.rawMessage);
      const status = forwardRes.success
        ? "FORWARDED"
        : forwardRes.error === "FLOOD_WAIT"
        ? "FLOOD_WAIT"
        : "FAILED";

      db.addForwardLog(
        {
          group_title: data.chatTitle,
          group_id: data.chatId,
          sender_name: data.senderName,
          matched_keywords: matchResult.matched.join(","),
          recipient: rec.username,
          status: status as any,
          message_id: data.messageId,
          details: forwardRes.error,
          text_snippet: data.text.slice(0, 120),
        },
        accountId
      );

      if (forwardRes.success) {
        db.recordForwardSuccess(rec.username, accountId);
        db.recordGroupForward(data.chatId, accountId);
      } else {
        db.recordForwardFailure(accountId);
      }

      if (settings.forward_delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, settings.forward_delay * 1000));
      }
    }
  });

  // Auto-connect all saved Telegram accounts concurrently on boot
  telegramManager.autoConnectAll(db.getAccountIds()).catch((err) => {
    console.error("[TelegramManager] Boot autoConnectAll error:", err);
  });

  // Health check & Keep-Alive for UptimeRobot / Render 24/7
  const healthHandler = (_req: Request, res: Response) => {
    res.json({
      status: "ok",
      service: "telegram-userbot-multi",
      accounts_count: db.getAccountIds().length,
      is_connected: telegramManager.anyConnected(),
      is_running: telegramManager.anyRunning(),
      time: new Date().toISOString()
    });
  };

  app.get("/health", healthHandler);
  app.head("/health", (_req: Request, res: Response) => res.status(200).end());
  app.get("/api/health", healthHandler);
  app.head("/api/health", (_req: Request, res: Response) => res.status(200).end());

  // 24/7 Auto-Reconnect interval across ALL accounts
  setInterval(async () => {
    await telegramManager.reconnectRunningAccounts(db.getAccountIds());
  }, 60000);

  // Auth Endpoints
  app.post("/api/auth/login", (req: Request, res: Response) => {
    const { username, password } = req.body;
    const settings = db.getSettings(db.getDefaultAccountId());
    if (username === settings.dashboard_username && (password === "change-this-password" || password === "admin" || password === "admin123")) {
      res.json({
        access_token: "jwt-token-telegram-userbot-admin",
        token_type: "bearer",
        user: username
      });
    } else {
      res.status(401).json({ detail: "اسم المستخدم أو كلمة المرور غير صحيحة" });
    }
  });

  app.get("/api/auth/token", (_req: Request, res: Response) => {
    res.json({
      access_token: "jwt-token-telegram-userbot-admin",
      token_type: "bearer",
      user: db.getSettings(db.getDefaultAccountId()).dashboard_username
    });
  });

  app.get("/api/auth/me", (_req: Request, res: Response) => {
    res.json({ username: db.getSettings(db.getDefaultAccountId()).dashboard_username, authenticated: true });
  });

  // ------------------------------------------------------------------
  // Multi-Account Management Endpoints
  // ------------------------------------------------------------------
  app.get("/api/accounts", (_req: Request, res: Response) => {
    const summaries = db.getAccountIds().map((id) => buildAccountSummary(id));
    res.json(summaries);
  });

  app.post("/api/accounts", (req: Request, res: Response) => {
    const { label, clone_from_account_id } = req.body || {};
    const created = db.createAccount(
      label,
      clone_from_account_id ? Number(clone_from_account_id) : undefined
    );
    // Ensure manager initializes isolated service instance
    telegramManager.getService(created.id);
    res.status(201).json({
      success: true,
      account: buildAccountSummary(created.id),
    });
  });

  const handleRenameAccount = (req: Request, res: Response) => {
    const id = Number(req.params.id);
    const { label } = req.body || {};
    if (!label || !String(label).trim()) {
      return res.status(400).json({ error: "اسم الحساب مطلوب" });
    }
    const updated = db.updateAccountLabel(id, String(label));
    if (!updated) {
      return res.status(404).json({ error: "الحساب غير موجود" });
    }
    res.json({ success: true, account: buildAccountSummary(id) });
  };
  app.patch("/api/accounts/:id", handleRenameAccount);
  app.put("/api/accounts/:id", handleRenameAccount);

  app.delete("/api/accounts/:id", (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!db.hasAccount(id)) {
      return res.status(404).json({ error: "الحساب غير موجود" });
    }
    const delRes = db.deleteAccount(id);
    if (!delRes.success) {
      return res.status(400).json({ error: delRes.error });
    }
    telegramManager.removeService(id);
    res.json({ success: true, message: "تم حذف الحساب وجلسته بنجاح" });
  });

  app.post("/api/accounts/:id/disconnect", (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!db.hasAccount(id)) {
      return res.status(404).json({ error: "الحساب غير موجود" });
    }
    const tg = telegramManager.getService(id);
    tg.clearSession();
    db.setAccountShouldRun(id, false);
    res.json({ success: true, message: "تم فصل جلسة تيليجرام لهذا الحساب مع الاحتفاظ بإعداداته", account: buildAccountSummary(id) });
  });

  app.post("/api/accounts/:id/start", async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!db.hasAccount(id)) return res.status(404).json({ error: "الحساب غير موجود" });
    const tg = telegramManager.getService(id);
    if (!tg.isConnected) {
      const connected = await tg.autoConnect();
      if (!connected) {
        return res.status(400).json({ success: false, status: "NEEDS_AUTH", error: "يجب تسجيل الدخول وربط حساب تيليجرام أولاً." });
      }
    }
    tg.isRunning = true;
    db.setAccountShouldRun(id, true);
    res.json({ success: true, status: "RUNNING", message: "تم تشغيل المراقبة لهذا الحساب", account: buildAccountSummary(id) });
  });

  app.post("/api/accounts/:id/stop", async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!db.hasAccount(id)) return res.status(404).json({ error: "الحساب غير موجود" });
    const tg = telegramManager.getService(id);
    await tg.pauseOnly();
    res.json({ success: true, status: "STOPPED", message: "تم إيقاف المراقبة لهذا الحساب", account: buildAccountSummary(id) });
  });

  app.post("/api/accounts/:id/restart", async (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!db.hasAccount(id)) return res.status(404).json({ error: "الحساب غير موجود" });
    const tg = telegramManager.getService(id);
    try {
      db.setAccountShouldRun(id, true);
      const ok = await tg.autoConnect();
      if (!ok) {
        return res.status(400).json({ success: false, status: "NEEDS_AUTH", error: "الحساب غير موثّق بعد" });
      }
      tg.isRunning = true;
      res.json({ success: true, status: "RUNNING", message: "تمت إعادة تشغيل جلسة الحساب بنجاح", account: buildAccountSummary(id) });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "فشل إعادة التشغيل" });
    }
  });

  // System Status & Controls (Account-Scoped)
  app.get("/api/system/status", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    const sessionExists = tg.hasSession();
    const settings = db.getSettings(accountId);
    const rec = db.getAccountRecord(accountId);

    res.json({
      account_id: accountId,
      account_label: rec.label,
      status: tg.isConnected && tg.isRunning ? "RUNNING" : tg.lastError && !tg.isConnected ? "ERROR" : "STOPPED",
      is_connected: tg.isConnected,
      session_exists: sessionExists || tg.isConnected,
      account: tg.account || tg.getCachedAccountProfile(),
      monitor_mode: settings.monitor_mode,
      matching_rule: "يكفي وجود كلمة مفتاحية واحدة فقط",
      keyword_threshold: 1,
      queue_size: 0,
      last_error: tg.lastError
    });
  });

  app.post("/api/system/start", async (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    if (!tg.isConnected) {
      const connected = await tg.autoConnect();
      if (!connected) {
        return res.status(400).json({ success: false, status: "NEEDS_AUTH", error: "يجب تسجيل الدخول وربط حساب تيليجرام أولاً." });
      }
    }
    tg.isRunning = true;
    db.setAccountShouldRun(accountId, true);
    res.json({ success: true, status: "RUNNING", message: "تم تشغيل نظام المراقبة بنجاح" });
  });

  app.post("/api/system/stop", async (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    await tg.pauseOnly();
    res.json({ success: true, status: "STOPPED", message: "تم إيقاف المراقبة مؤقتاً" });
  });

  app.post("/api/system/restart", async (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    try {
      db.setAccountShouldRun(accountId, true);
      await tg.autoConnect();
      tg.isRunning = true;
      res.json({ success: true, status: "RUNNING", message: "تمت إعادة تشغيل الجلسة بنجاح" });
    } catch (e: any) {
      res.status(500).json({ error: e.message || "فشل إعادة التشغيل" });
    }
  });

  // Real Telegram MTProto Authentication Endpoints (Account-Scoped)
  const handleRequestCode = async (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    const { phone } = req.body;
    if (!phone || !phone.trim()) {
      return res.status(400).json({ error: "رقم الهاتف مطلوب" });
    }
    try {
      const result = await tg.requestCode(phone.trim());
      res.json({
        success: true,
        account_id: accountId,
        message: result.message,
        phone_code_hash: result.phoneCodeHash,
        is_code_via_app: result.isCodeViaApp,
      });
    } catch (err: any) {
      console.error(`[Account #${accountId}] Error in request-code:`, err);
      res.status(400).json({ error: err.message || "فشل إرسال رمز تسجيل الدخول عبر تيليجرام" });
    }
  };

  app.post("/api/system/telegram/request-code", handleRequestCode);
  app.post("/api/system/telegram/send-code", handleRequestCode);
  app.post("/api/telegram/send-code", handleRequestCode);
  app.post("/api/telegram/request-code", handleRequestCode);
  app.post("/api/auth/send-code", handleRequestCode);
  app.post("/api/auth/request-code", handleRequestCode);

  const handleVerifyCode = async (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    const { code, password } = req.body;
    if (!code || !code.trim()) {
      return res.status(400).json({ error: "رمز التحقق مطلوب" });
    }
    try {
      const result = await tg.verifyCode(code.trim(), password);
      if (result.requires2FA) {
        return res.json({
          status: "2fa_required",
          message: "Password needed",
          requires_2fa: true,
          error: result.error,
          account_id: accountId,
        });
      }
      if (result.success && result.account) {
        tg.getDialogGroups().then((groups) => {
          if (groups && groups.length > 0) {
            db.syncMonitoredGroups(groups, accountId);
          }
        });

        return res.json({
          success: true,
          status: "RUNNING",
          account_id: accountId,
          user: result.account,
        });
      }
    } catch (err: any) {
      console.error(`[Account #${accountId}] Error in verify-code:`, err);
      return res.status(400).json({ error: err.message || "رمز التحقق غير صحيح" });
    }
  };

  app.post("/api/system/telegram/verify-code", handleVerifyCode);
  app.post("/api/system/telegram/verify", handleVerifyCode);
  app.post("/api/system/telegram/login", handleVerifyCode);
  app.post("/api/telegram/verify-code", handleVerifyCode);
  app.post("/api/telegram/verify", handleVerifyCode);
  app.post("/api/auth/verify-code", handleVerifyCode);
  app.post("/api/auth/verify", handleVerifyCode);

  const handleVerifyPassword = async (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    const { password } = req.body;
    if (!password) {
      return res.status(400).json({ error: "كلمة مرور التحقق بخطوتين مطلوبة" });
    }
    try {
      const result = await tg.verifyPassword(password);
      if (result.success && result.account) {
        tg.getDialogGroups().then((groups) => {
          if (groups && groups.length > 0) {
            db.syncMonitoredGroups(groups, accountId);
          }
        });

        return res.json({
          success: true,
          status: "connected",
          account_id: accountId,
          user: result.account,
          message: "تم التحقق من كلمة مرور 2FA بنجاح",
        });
      }
      return res.status(400).json({ error: result.error || "كلمة مرور 2FA غير صحيحة" });
    } catch (err: any) {
      console.error(`[Account #${accountId}] Error in verify-password:`, err);
      return res.status(400).json({ error: err.message || "كلمة مرور 2FA غير صحيحة" });
    }
  };

  app.post("/api/system/telegram/verify-2fa", handleVerifyPassword);
  app.post("/api/system/telegram/verify-password", handleVerifyPassword);
  app.post("/api/telegram/verify-password", handleVerifyPassword);
  app.post("/api/telegram/verify-2fa", handleVerifyPassword);
  app.post("/api/auth/verify-password", handleVerifyPassword);
  app.post("/api/auth/verify-2fa", handleVerifyPassword);

  app.get("/api/telegram/status", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    res.json({
      account_id: accountId,
      is_connected: tg.isConnected,
      status: tg.isConnected && tg.isRunning ? "RUNNING" : "STOPPED",
      account: tg.account || tg.getCachedAccountProfile(),
      last_error: tg.lastError,
    });
  });

  // Message Tester Endpoint (Account-Scoped)
  app.post("/api/system/test-message", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const { text } = req.body;
    if (!text) {
      return res.status(400).json({ error: "نص الرسالة مطلوب" });
    }

    const keywords = db.getKeywords(accountId);
    const activeKws = keywords.filter((k) => k.enabled).map((k) => k.keyword);
    const result = KeywordMatcherTS.matchMessage(text, activeKws);

    res.json({
      raw_text: text,
      normalized_text: result.normalized,
      tokens: result.tokens,
      is_match: result.isMatch,
      matched_keywords: result.matched,
      matching_rule: "يكفي وجود كلمة مفتاحية واحدة فقط",
      explanation: result.isMatch
        ? `تمت المطابقة بنجاح لاكتشاف الكلمات المفتاحية: [${result.matched.join("، ")}]`
        : "لم يتم العثور على أي كلمة مفتاحية مفعلة في نص الرسالة."
    });
  });

  // Message Simulator Endpoint (Account-Scoped)
  app.post("/api/system/simulate-incoming", async (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const { text, group_title, sender_name, message_id } = req.body;
    const msgId = Number(message_id) || Math.floor(1000 + Math.random() * 9000);
    const gTitle = group_title || "مجموعة تجريبية";
    const sender = sender_name || "مستخدم تيليجرام";
    const chatId = -10099887766;

    const keywords = db.getKeywords(accountId);
    const activeKws = keywords.filter((k) => k.enabled).map((k) => k.keyword);
    const matchResult = KeywordMatcherTS.matchMessage(text, activeKws);

    db.recordGroupMessage(chatId, gTitle, matchResult.isMatch, accountId);

    if (!matchResult.isMatch) {
      return res.json({
        success: true,
        matched: false,
        message: "تم فحص الرسالة ولم تطابق أي كلمة مفتاحية مفعلة (تم تجاهلها بسلام).",
        normalized: matchResult.normalized
      });
    }

    matchResult.matched.forEach((kw) => {
      db.incrementKeywordMatch(kw, accountId);
    });

    const activeRecipients = db.getRecipients(accountId).filter((r) => r.enabled);
    const forwardResults: any[] = [];

    for (const rec of activeRecipients) {
      const dedupKey = `${accountId}:${chatId}:${msgId}:${rec.username}`;
      const isDuplicate = db.isDuplicate(dedupKey, accountId);

      if (isDuplicate) {
        forwardResults.push({
          recipient: rec.username,
          status: "SKIPPED",
          reason: "Deduplication: Already forwarded previously"
        });
      } else {
        db.addDedupKey(dedupKey, accountId);
        db.recordForwardSuccess(rec.username, accountId);

        const logEntry = db.addForwardLog(
          {
            group_title: gTitle,
            group_id: chatId,
            message_id: msgId,
            sender_name: sender,
            matched_keywords: matchResult.matched.join(","),
            recipient: rec.username,
            status: "FORWARDED",
            details: undefined,
            text_snippet: text.slice(0, 120)
          },
          accountId
        );

        forwardResults.push({
          recipient: rec.username,
          status: "FORWARDED",
          timestamp: logEntry.timestamp
        });
      }
    }

    res.json({
      success: true,
      matched: true,
      matched_keywords: matchResult.matched,
      normalized: matchResult.normalized,
      recipients_forwarded: forwardResults
    });
  });

  // Keywords CRUD (Account-Scoped)
  app.get("/api/keywords", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    res.json(db.getKeywords(accountId));
  });

  app.post("/api/keywords", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const { keyword } = req.body;
    if (!keyword || !keyword.trim()) {
      return res.status(400).json({ detail: "الكلمة المفتاحية لا يمكن أن تكون فارغة" });
    }
    const clean = keyword.trim();
    const existing = db.getKeywords(accountId).find((k) => k.keyword.toLowerCase() === clean.toLowerCase());
    if (existing) {
      return res.status(400).json({ detail: "الكلمة المفتاحية موجودة مسبقاً" });
    }

    const newItem = db.addKeyword(clean, accountId);
    res.status(201).json(newItem);
  });

  app.put("/api/keywords/:id", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const id = Number(req.params.id);
    const updated = db.updateKeyword(id, req.body, accountId);
    if (!updated) return res.status(404).json({ detail: "الكلمة غير موجودة" });
    res.json(updated);
  });

  app.delete("/api/keywords/:id", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const id = Number(req.params.id);
    const success = db.deleteKeyword(id, accountId);
    if (!success) return res.status(404).json({ detail: "الكلمة غير موجودة" });
    res.json({ success: true, message: "تم حذف الكلمة بنجاح" });
  });

  // Recipients CRUD (Account-Scoped)
  app.get("/api/recipients", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    res.json(db.getRecipients(accountId));
  });

  app.post("/api/recipients", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const { username } = req.body;
    if (!username || !username.trim()) {
      return res.status(400).json({ detail: "اسم المستخدم مطلوب" });
    }
    const newItem = db.addRecipient(username, accountId);
    res.status(201).json(newItem);
  });

  app.put("/api/recipients/:id", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const id = Number(req.params.id);
    const updated = db.updateRecipient(id, req.body, accountId);
    if (!updated) return res.status(404).json({ detail: "المستلم غير موجود" });
    res.json(updated);
  });

  app.delete("/api/recipients/:id", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const id = Number(req.params.id);
    const success = db.deleteRecipient(id, accountId);
    if (!success) return res.status(404).json({ detail: "المستلم غير موجود" });
    res.json({ success: true, message: "تم حذف المستلم بنجاح" });
  });

  app.post("/api/recipients/:id/test", async (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    const id = Number(req.params.id);
    const item = db.getRecipients(accountId).find((r) => r.id === id);
    if (!item) return res.status(404).json({ detail: "المستلم غير موجود" });

    if (!tg.isConnected || !tg.client) {
      return res.json({
        success: false,
        message: `حساب Telegram غير متصل حالياً. يرجى تسجيل الدخول أولاً لتجربة الإرسال المباشر إلى ${item.username}.`
      });
    }

    try {
      await tg.client.sendMessage(item.username, {
        message: "🔔 رسالة اختبار من نظام فلترة وتحويل التيليجرام: الاتصال بالمستلم يعمل بنجاح.",
      });
      return res.json({
        success: true,
        message: `تم إرسال رسالة اختبار بنجاح إلى ${item.username}`
      });
    } catch (e: any) {
      return res.json({ success: false, error: `تعذر الإرسال إلى ${item.username}: ${e.message || e}` });
    }
  });

  // Groups Management (Account-Scoped)
  app.get("/api/groups", async (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    try {
      if (tg.isConnected) {
        try {
          const liveGroups = await tg.getDialogGroups();
          if (liveGroups && liveGroups.length > 0) {
            db.syncMonitoredGroups(liveGroups, accountId);
          }
        } catch (tgErr) {
          console.warn(`[Account #${accountId}] Error fetching dialog groups in GET /api/groups:`, tgErr);
        }
      }
      res.json(db.getMonitoredGroups(accountId));
    } catch (err: any) {
      console.error("Error in GET /api/groups:", err);
      res.status(500).json({ error: err.message || "فشل جلب المجموعات" });
    }
  });

  app.put("/api/groups/:id", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const id = Number(req.params.id);
    const updated = db.updateGroup(id, req.body, accountId);
    if (!updated) return res.status(404).json({ detail: "المجموعة غير موجودة" });
    res.json(updated);
  });

  app.post("/api/groups/sync", async (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    try {
      if (!tg.isConnected) {
        return res.status(400).json({
          success: false,
          error: "حساب تيليجرام غير متصل حالياً. يرجى تسجيل الدخول أولاً لتتمكن من مزامنة المجموعات الفعلية.",
          count: db.getMonitoredGroups(accountId).length,
          groups: db.getMonitoredGroups(accountId),
        });
      }

      const realGroups = await tg.getDialogGroups();
      const synced = db.syncMonitoredGroups(realGroups, accountId);
      return res.json({
        success: true,
        count: synced.length,
        groups: synced,
      });
    } catch (err: any) {
      console.error("Error in /api/groups/sync:", err);
      res.status(500).json({ error: err.message || "فشل مزامنة المجموعات من تيليجرام" });
    }
  });

  // Logs (Account-Scoped)
  app.get("/api/logs", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const status = req.query.status as string;
    const recipient = req.query.recipient as string;
    const keyword = req.query.keyword as string;

    let logs = db.getForwardLogs(accountId);
    if (status && status !== "ALL") {
      logs = logs.filter((l) => l.status === status);
    }
    if (recipient) {
      logs = logs.filter((l) => l.recipient.toLowerCase().includes(recipient.toLowerCase()));
    }
    if (keyword) {
      logs = logs.filter((l) => l.matched_keywords.includes(keyword));
    }
    res.json(logs);
  });

  app.delete("/api/logs", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    db.clearLogs(accountId);
    res.json({ success: true, message: "تم مسح السجلات بنجاح" });
  });

  // Stats (Account-Scoped)
  app.get("/api/stats", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const keywords = db.getKeywords(accountId);
    const recipients = db.getRecipients(accountId);
    const monitoredGroups = db.getMonitoredGroups(accountId);
    const forwardLogs = db.getForwardLogs(accountId);
    const metrics = db.getMetrics(accountId);

    const activeKeywordsCount = keywords.filter((k) => k.enabled).length;
    const activeRecipientsCount = recipients.filter((r) => r.enabled).length;
    const monitoredGroupsCount = monitoredGroups.filter((g) => g.is_monitored).length;

    const topKeywords = [...keywords]
      .sort((a, b) => b.matched_count - a.matched_count)
      .slice(0, 8)
      .map((k) => ({ name: k.keyword, count: k.matched_count }));

    const topGroups = [...monitoredGroups]
      .sort((a, b) => b.matched_count - a.matched_count)
      .slice(0, 8)
      .map((g) => ({ name: g.title, matched: g.matched_count, forwarded: g.forwarded_count || g.messages_count }));

    const topRecipients = [...recipients]
      .sort((a, b) => b.forwarded_count - a.forwarded_count)
      .slice(0, 8)
      .map((r) => ({ name: r.username, count: r.forwarded_count }));

    const recentActivity = forwardLogs.slice(0, 6).map((l) => ({
      id: l.id,
      timestamp: l.timestamp,
      group: l.group_title,
      matched: l.matched_keywords,
      recipient: l.recipient,
      status: l.status,
    }));

    res.json({
      total_messages_monitored: metrics.total_messages_monitored,
      total_messages_matched: metrics.total_messages_matched,
      total_forwards_successful: metrics.total_forwards_successful,
      total_forwards_failed: metrics.total_forwards_failed,
      active_keywords_count: activeKeywordsCount,
      active_recipients_count: activeRecipientsCount,
      monitored_groups_count: monitoredGroupsCount,
      top_keywords: topKeywords,
      top_groups: topGroups,
      top_recipients: topRecipients,
      recent_activity: recentActivity,
    });
  });

  // Settings (Account-Scoped)
  app.get("/api/settings", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const tg = telegramManager.getService(accountId);
    const settings = db.getSettings(accountId);
    res.json({
      telegram: {
        api_id: 25002565,
        phone: tg.account?.phone || tg.getCachedAccountProfile()?.phone || "",
        is_connected: tg.isConnected,
        status: tg.isConnected && tg.isRunning ? "RUNNING" : "STOPPED",
        session_name: `telegram_session_${accountId}.json`
      },
      filtering: {
        matching_rule: "يكفي وجود كلمة مفتاحية واحدة فقط (ANY Keyword)",
        keyword_threshold: 1,
        threshold_editable: false,
        allowed_chat_types: ["Groups (مجموعات فقط)"],
        ignored_types: ["Private Chats", "Channels", "Bots", "Saved Messages"]
      },
      forwarding: {
        forward_delay: settings.forward_delay,
        retry_attempts: settings.retry_attempts,
        forward_method: "MTProto Native Message Forward (يحافظ على الميديا والمعلومات)"
      },
      monitoring: {
        monitor_mode: settings.monitor_mode
      },
      system: {
        timezone: settings.timezone,
        log_level: settings.log_level,
        dashboard_username: settings.dashboard_username
      }
    });
  });

  app.put("/api/settings", (req: Request, res: Response) => {
    const accountId = resolveAccountId(req);
    const updated = db.updateSettings(req.body, accountId);
    res.json({ success: true, message: "تم تحديث الإعدادات بنجاح", settings: updated });
  });

  // Vite Middleware for SPA Frontend
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Telegram Userbot Multi-Account Web Dashboard & API running at http://0.0.0.0:${PORT}`);
  });
}

startServer();
