import fs from "fs";
import path from "path";
import { TelegramClient, Api, password as telegramPassword } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { NewMessage, NewMessageEvent, Raw } from "telegram/events/index.js";
import { db } from "./database";

const DATA_DIR = path.join(process.cwd(), "data");
const LEGACY_SESSION_FILE = path.join(DATA_DIR, "telegram_session.json");

export interface TelegramAccountInfo {
  id: number;
  first_name: string;
  last_name: string;
  username: string;
  phone: string;
}

export interface IncomingMessagePayload {
  accountId: number;
  chatId: number;
  chatTitle: string;
  messageId: number;
  senderName: string;
  senderId?: string;
  senderUsername?: string | null;
  isOutgoing: boolean;
  text: string;
  rawMessage: any;
}

export class AccountTelegramService {
  private apiId: number = 25002565;
  private apiHash: string = "9b6218bccd56051ca8ac7acb9eb71066";

  public readonly accountId: number;
  public readonly sessionFile: string;

  public client: TelegramClient | null = null;
  public pendingClient: TelegramClient | null = null;
  public pendingPhone: string = "";
  public pendingPhoneCodeHash: string = "";

  public isConnected: boolean = false;
  public isRunning: boolean = false;
  public account: TelegramAccountInfo | null = null;
  public lastError: string | null = null;

  private syncTimer: NodeJS.Timeout | null = null;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private isSyncing: boolean = false;
  private processedMsgCache: Map<string, number> = new Map();

  private onIncomingMessageCallback?: (data: IncomingMessagePayload) => Promise<void>;

  constructor(accountId: number) {
    this.accountId = accountId;
    this.sessionFile = path.join(DATA_DIR, `telegram_session_${accountId}.json`);
    this.ensureDataDir();
    this.migrateLegacySessionIfNeeded();
  }

  private ensureDataDir() {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
    } catch (e) {
      console.error(`[Account #${this.accountId}] Failed to create data directory:`, e);
    }
  }

  private migrateLegacySessionIfNeeded() {
    try {
      if (this.accountId === 1 && !fs.existsSync(this.sessionFile) && fs.existsSync(LEGACY_SESSION_FILE)) {
        fs.copyFileSync(LEGACY_SESSION_FILE, this.sessionFile);
        console.log(`[Account #1] Migrated legacy session -> ${this.sessionFile}`);
      }
    } catch (e) {
      console.warn(`[Account #1] Legacy session migration warning:`, e);
    }
  }

  public setOnIncomingMessage(cb: (data: IncomingMessagePayload) => Promise<void>) {
    this.onIncomingMessageCallback = cb;
  }

  public hasSession(): boolean {
    const s = this.loadSessionString();
    return Boolean(s && s.session);
  }

  public getStatusCode(): "RUNNING" | "STOPPED" | "STARTING" | "RECONNECTING" | "ERROR" {
    if (this.isConnected && this.isRunning) return "RUNNING";
    if (this.lastError && !this.isConnected) return "ERROR";
    return "STOPPED";
  }

  private loadSessionString(): { session: string; phone?: string; account?: TelegramAccountInfo } | null {
    try {
      if (fs.existsSync(this.sessionFile)) {
        const raw = fs.readFileSync(this.sessionFile, "utf-8");
        return JSON.parse(raw);
      }
    } catch (e) {
      console.error(`[Account #${this.accountId}] Error reading session file:`, e);
    }
    return null;
  }

  public getCachedAccountProfile(): TelegramAccountInfo | null {
    if (this.account) return this.account;
    const saved = this.loadSessionString();
    return saved?.account || null;
  }

  private saveSessionString(session: string, phone: string, account?: TelegramAccountInfo) {
    try {
      this.ensureDataDir();
      fs.writeFileSync(
        this.sessionFile,
        JSON.stringify({ session, phone, account, updatedAt: new Date().toISOString() }, null, 2),
        "utf-8"
      );
      console.log(`[Account #${this.accountId}] Session saved to ${this.sessionFile}`);
    } catch (e) {
      console.error(`[Account #${this.accountId}] Error saving session file:`, e);
    }
  }

  public isAuthError(err: any): boolean {
    if (!err) return false;
    const msg = String(err?.errorMessage || err?.message || err || "");
    return (
      msg.includes("SESSION_REVOKED") ||
      msg.includes("AUTH_KEY_UNREGISTERED") ||
      msg.includes("USER_DEACTIVATED") ||
      msg.includes("SESSION_EXPIRED") ||
      msg.includes("401") ||
      msg.includes("AUTH_KEY_INVALID")
    );
  }

  public handleSessionRevoked(reason?: string) {
    console.warn(`[Account #${this.accountId}] Session revoked or expired (${reason || "SESSION_REVOKED"}). Cleaning up active session...`);
    this.stopBackgroundSync();
    this.lastError = "تم إلغاء أو انتهاء صلاحية جلسة تيليجرام (SESSION_REVOKED). يرجى تسجيل الدخول مجددًا برقم الهاتف ورمز التحقق.";
    this.clearSession();
  }

  public clearSession() {
    this.stopBackgroundSync();
    try {
      if (fs.existsSync(this.sessionFile)) {
        fs.unlinkSync(this.sessionFile);
      }
      if (this.accountId === 1 && fs.existsSync(LEGACY_SESSION_FILE)) {
        fs.unlinkSync(LEGACY_SESSION_FILE);
      }
      this.isConnected = false;
      this.isRunning = false;
      this.account = null;
      if (this.pendingClient) {
        try {
          this.pendingClient.disconnect();
        } catch (_) {}
        this.pendingClient = null;
      }
      if (this.client) {
        try {
          this.client.disconnect();
        } catch (_) {}
        this.client = null;
      }
      console.log(`[Account #${this.accountId}] Session cleared and client disconnected cleanly.`);
    } catch (e) {
      console.error(`[Account #${this.accountId}] Error clearing session:`, e);
    }
  }

  public async pauseOnly() {
    this.isRunning = false;
    db.setAccountShouldRun(this.accountId, false);
  }

  public async autoConnect(): Promise<boolean> {
    const saved = this.loadSessionString();
    if (!saved || !saved.session) {
      return false;
    }

    const accountRec = db.getAccountRecord(this.accountId);
    console.log(`[Account #${this.accountId}] Existing session found. Initializing Telegram Client...`);
    try {
      if (this.client) {
        try {
          await this.client.disconnect();
        } catch (_) {}
        this.client = null;
      }

      const session = new StringSession(saved.session);
      this.client = new TelegramClient(session, this.apiId, this.apiHash, {
        connectionRetries: 3,
        useWSS: false,
        autoReconnect: false,
      });

      await this.client.connect();

      const authorized = await this.client.checkAuthorization();
      if (!authorized) {
        console.warn(`[Account #${this.accountId}] Saved session is no longer authorized.`);
        this.handleSessionRevoked("Saved session unauthorized");
        return false;
      }

      const me = (await this.client.getMe()) as Api.User;
      this.account = {
        id: Number(me.id),
        first_name: me.firstName || "",
        last_name: me.lastName || "",
        username: me.username || "",
        phone: me.phone || saved.phone || "",
      };
      this.isConnected = true;
      this.isRunning = accountRec.should_run !== false;
      this.lastError = null;

      console.log(`[Account #${this.accountId}] Authenticated as @${this.account.username || this.account.first_name} (Running: ${this.isRunning})`);

      this.registerEventHandler();
      this.startBackgroundSync();
      return true;
    } catch (err: any) {
      console.error(`[Account #${this.accountId}] Auto-connect failed:`, err);
      if (this.isAuthError(err)) {
        this.handleSessionRevoked(err?.message || "SESSION_REVOKED");
      } else {
        this.lastError = err.message || String(err);
        this.isConnected = false;
        if (this.client) {
          try {
            this.client.disconnect();
          } catch (_) {}
          this.client = null;
        }
      }
      return false;
    }
  }

  public async requestCode(phoneNumber: string): Promise<{ success: boolean; phoneCodeHash: string; isCodeViaApp?: boolean; message?: string }> {
    const cleanPhone = phoneNumber.trim().replace(/\s+/g, "");
    console.log(`[Account #${this.accountId}] Initiating MTProto sendCode for ${cleanPhone}...`);

    try {
      if (this.pendingClient) {
        try {
          await this.pendingClient.disconnect();
        } catch (_) {}
      }

      const session = new StringSession("");
      this.pendingClient = new TelegramClient(session, this.apiId, this.apiHash, {
        connectionRetries: 5,
        useWSS: false,
      });

      await this.pendingClient.connect();

      const res = await this.pendingClient.sendCode(
        { apiId: this.apiId, apiHash: this.apiHash },
        cleanPhone,
        false
      );

      this.pendingPhone = cleanPhone;
      this.pendingPhoneCodeHash = res.phoneCodeHash;

      return {
        success: true,
        phoneCodeHash: res.phoneCodeHash,
        isCodeViaApp: res.isCodeViaApp,
        message: res.isCodeViaApp
          ? "تم إرسال رمز تسجيل الدخول إلى تطبيق Telegram على أجهزتك الأخرى."
          : "تم إرسال رمز تسجيل الدخول عبر رسالة نصية SMS إلى هاتفك."
      };
    } catch (err: any) {
      console.error(`[Account #${this.accountId}] requestCode error:`, err);
      const rawMsg = err.message || String(err);
      let userMsg = rawMsg;

      if (rawMsg.includes("PHONE_NUMBER_INVALID")) {
        userMsg = "رقم الهاتف غير صالح في تيليجرام (PHONE_NUMBER_INVALID). يرجى التأكد من كتابة المفتاح الدولي بشكل صحيح مثل +967xxxxxxxxx";
      } else if (rawMsg.includes("PHONE_NUMBER_UNREGISTERED")) {
        userMsg = "رقم الهاتف هذا غير مسجل في تيليجرام (PHONE_NUMBER_UNREGISTERED).";
      } else if (rawMsg.includes("FLOOD_WAIT")) {
        userMsg = `تم حظرك مؤقتاً لتكرار المحاولات (${rawMsg}). يرجى الانتظار والمحاولة لاحقاً.`;
      }

      throw new Error(`${userMsg} [الخطأ الأصلي من Telegram: ${rawMsg}]`);
    }
  }

  public async verifyCode(
    code: string,
    password?: string
  ): Promise<{ success: boolean; requires2FA?: boolean; account?: TelegramAccountInfo; error?: string }> {
    if (!this.pendingClient || !this.pendingPhone || !this.pendingPhoneCodeHash) {
      throw new Error("لم يتم العثور على طلب تسجيل دخول نشط لهذا الحساب. يرجى طلب الرمز أولاً.");
    }

    try {
      let user: any = null;

      try {
        const res = await this.pendingClient.invoke(
          new Api.auth.SignIn({
            phoneNumber: this.pendingPhone,
            phoneCodeHash: this.pendingPhoneCodeHash,
            phoneCode: code.trim(),
          })
        );
        user = (res as any).user;
      } catch (signInErr: any) {
        if (signInErr.message?.includes("SESSION_PASSWORD_NEEDED")) {
          if (!password) {
            return {
              success: false,
              requires2FA: true,
              error: "هذا الحساب محمي بكلمة مرور التحقق بخطوتين (2FA). يرجى إدخال كلمة المرور للمتابعة.",
            };
          }

          const passwordSrp = await this.pendingClient.invoke(new Api.account.GetPassword());
          const passwordSrpResult = await telegramPassword.computeCheck(passwordSrp, password);
          const res2fa = await this.pendingClient.invoke(
            new Api.auth.CheckPassword({
              password: passwordSrpResult,
            })
          );
          user = (res2fa as any).user;
        } else {
          throw signInErr;
        }
      }

      if (this.client && this.client !== this.pendingClient) {
        try {
          await this.client.disconnect();
        } catch (_) {}
      }

      this.client = this.pendingClient;
      this.pendingClient = null;

      const sessionString = (this.client.session as any).save();
      const me = user || ((await this.client.getMe()) as Api.User);
      this.account = {
        id: Number(me.id),
        first_name: me.firstName || "",
        last_name: me.lastName || "",
        username: me.username || "",
        phone: me.phone || this.pendingPhone,
      };

      this.saveSessionString(sessionString, this.pendingPhone, this.account);
      this.isConnected = true;
      this.isRunning = true;
      this.lastError = null;
      db.setAccountShouldRun(this.accountId, true);

      // Auto-label account workspace if still default generic name
      const rec = db.getAccountRecord(this.accountId);
      if (rec && (rec.label.startsWith("حساب تيليجرام") || rec.label.startsWith("الحساب الرئيسي"))) {
        const display = this.account.username
          ? `@${this.account.username}`
          : this.account.first_name || this.account.phone;
        if (display) {
          db.updateAccountLabel(this.accountId, display);
        }
      }

      this.registerEventHandler();
      this.startBackgroundSync();

      return {
        success: true,
        account: this.account,
      };
    } catch (err: any) {
      console.error(`[Account #${this.accountId}] verifyCode error:`, err);
      const raw = err.message || String(err);
      let msg = raw;
      if (raw.includes("PHONE_CODE_INVALID") || raw.includes("PHONE_CODE_EXPIRED")) {
        msg = "رمز التحقق غير صحيح أو انتهت صلاحيته في تيليجرام.";
      } else if (raw.includes("PASSWORD_HASH_INVALID")) {
        msg = "كلمة مرور التحقق بخطوتين (2FA) غير صحيحة.";
      }
      throw new Error(`${msg} [خطأ تيليجرام: ${raw}]`);
    }
  }

  public async verifyPassword(password: string): Promise<{ success: boolean; account?: TelegramAccountInfo; error?: string }> {
    if (!this.pendingClient) {
      throw new Error("لم يتم العثور على جلسة تسجيل دخول نشطة لهذا الحساب. يرجى طلب الرمز أولاً.");
    }

    try {
      const passwordSrp = await this.pendingClient.invoke(new Api.account.GetPassword());
      const passwordSrpResult = await telegramPassword.computeCheck(passwordSrp, password);
      await this.pendingClient.invoke(
        new Api.auth.CheckPassword({
          password: passwordSrpResult,
        })
      );

      if (this.client && this.client !== this.pendingClient) {
        try {
          await this.client.disconnect();
        } catch (_) {}
      }

      this.client = this.pendingClient;
      this.pendingClient = null;

      const sessionString = (this.client.session as any).save();
      const me = (await this.client.getMe()) as any;
      this.account = {
        id: Number(me.id),
        username: me.username || "",
        first_name: me.firstName || "Telegram User",
        last_name: me.lastName || "",
        phone: me.phone || this.pendingPhone,
      };

      this.saveSessionString(sessionString, this.pendingPhone || "", this.account);
      this.isConnected = true;
      this.isRunning = true;
      this.lastError = null;
      db.setAccountShouldRun(this.accountId, true);

      const rec = db.getAccountRecord(this.accountId);
      if (rec && (rec.label.startsWith("حساب تيليجرام") || rec.label.startsWith("الحساب الرئيسي"))) {
        const display = this.account.username
          ? `@${this.account.username}`
          : this.account.first_name || this.account.phone;
        if (display) {
          db.updateAccountLabel(this.accountId, display);
        }
      }

      this.registerEventHandler();
      this.startBackgroundSync();

      return {
        success: true,
        account: this.account,
      };
    } catch (err: any) {
      console.error(`[Account #${this.accountId}] verifyPassword error:`, err);
      const raw = err.message || String(err);
      let msg = raw;
      if (raw.includes("PASSWORD_HASH_INVALID")) {
        msg = "كلمة مرور التحقق بخطوتين (2FA) غير صحيحة.";
      }
      return { success: false, error: msg };
    }
  }

  public async processMessage(msg: any, knownGroupTitle?: string) {
    if (!msg || !this.isRunning) return;

    try {
      const text = msg.message || msg.text || msg.caption || "";
      if (!text || !text.trim()) return;

      const isOutgoing = Boolean(msg.out);

      let senderId = "";
      let senderUsername: string | null = null;
      let senderName = isOutgoing ? "حسابي (Self / Outgoing)" : "عضو في المجموعة";

      if (isOutgoing && this.account) {
        senderId = String(this.account.id || "");
        senderUsername = this.account.username ? `@${this.account.username}` : null;
        senderName = `${this.account.first_name || ""} ${this.account.last_name || ""}`.trim() || "حسابي (Self)";
      }

      if (!isOutgoing) {
        if (msg.sender) {
          const s = msg.sender;
          if (s.id) senderId = String(s.id);
          if (s.username) senderUsername = `@${s.username}`;
          if (s.firstName) senderName = `${s.firstName} ${s.lastName || ""}`.trim();
          else if (s.title) senderName = s.title;
        } else if (typeof msg.getSender === "function") {
          try {
            const s = await msg.getSender();
            if (s) {
              if (s.id) senderId = String(s.id);
              if (s.username) senderUsername = `@${s.username}`;
              if (s.firstName) senderName = `${s.firstName} ${s.lastName || ""}`.trim();
              else if (s.title) senderName = s.title;
            }
          } catch (_) {}
        }
      }

      if (!senderId && msg.fromId) {
        if ("userId" in msg.fromId) senderId = String(msg.fromId.userId);
        else if ("channelId" in msg.fromId) senderId = String(msg.fromId.channelId);
        else if ("chatId" in msg.fromId) senderId = String(msg.fromId.chatId);
      }
      if (!senderId && msg.senderId) {
        senderId = String(msg.senderId);
      }

      let chatIdStr = "";
      let chatIdNum = 0;
      const peer = msg.peerId;

      const isChannelPeer = peer instanceof Api.PeerChannel || (peer as any)?.className === "PeerChannel";
      const isChatPeer = peer instanceof Api.PeerChat || (peer as any)?.className === "PeerChat";
      const isUserPeer = peer instanceof Api.PeerUser || (peer as any)?.className === "PeerUser";

      if (isChannelPeer) {
        const rawId = String((peer as any).channelId || "");
        chatIdStr = rawId.startsWith("-100") ? rawId : `-100${rawId.replace(/^-/, "")}`;
        chatIdNum = Number(chatIdStr);
      } else if (isChatPeer) {
        const rawId = String((peer as any).chatId || "");
        chatIdStr = rawId.startsWith("-") ? rawId : `-${rawId}`;
        chatIdNum = Number(chatIdStr);
      } else if (isUserPeer) {
        chatIdStr = String((peer as any).userId || "");
        chatIdNum = Number(chatIdStr);
      } else if (typeof msg.chatId !== "undefined") {
        chatIdStr = String(msg.chatId);
        chatIdNum = Number(msg.chatId);
      }

      let isGroup = false;
      if (isChatPeer) {
        isGroup = true;
      } else if (isChannelPeer) {
        isGroup = !msg.post;
      } else if (isUserPeer) {
        isGroup = false;
      }

      const accountGroups = db.getMonitoredGroups(this.accountId);
      if (!isGroup && chatIdStr) {
        const bareId = chatIdStr.replace(/^-100|-/, "");
        const inDb = accountGroups.some((g) => {
          const gStr = String(g.chat_id);
          return gStr === chatIdStr || gStr.replace(/^-100|-/, "") === bareId;
        });
        if (inDb) isGroup = true;
      }

      if (!isGroup) return;

      let chatTitle = knownGroupTitle || "";
      if (!chatTitle || chatTitle === "مجموعة تيليجرام") {
        const bareId = chatIdStr.replace(/^-100|-/, "");
        const dbGroup = accountGroups.find(
          (g) => String(g.chat_id) === chatIdStr || String(g.chat_id).replace(/^-100|-/, "") === bareId
        );
        if (dbGroup && dbGroup.title) chatTitle = dbGroup.title;
      }
      if (!chatTitle || chatTitle === "مجموعة تيليجرام") {
        try {
          if (this.client && peer) {
            const entity = await this.client.getEntity(peer);
            if (entity && "title" in entity && (entity as any).title) {
              chatTitle = (entity as any).title;
            }
          }
        } catch (_) {}
      }
      if (!chatTitle) chatTitle = "مجموعة تيليجرام";

      if (this.onIncomingMessageCallback) {
        await this.onIncomingMessageCallback({
          accountId: this.accountId,
          chatId: chatIdNum,
          chatTitle,
          messageId: msg.id,
          senderName,
          senderId,
          senderUsername,
          isOutgoing,
          text,
          rawMessage: msg,
        });
      }
    } catch (err) {
      console.error(`[Account #${this.accountId}] Error in processMessage:`, err);
    }
  }

  private registerEventHandler() {
    if (!this.client) return;

    try {
      this.client.addEventHandler(async (event: NewMessageEvent) => {
        if (!this.isRunning) return;
        const msg = event.message;
        if (!msg) return;

        let groupTitle = "";
        try {
          const chat = await event.getChat();
          if (chat && "title" in chat && (chat as any).title) {
            groupTitle = (chat as any).title;
          }
        } catch (_) {}

        const peer = msg.peerId;
        let cId = "";
        if (peer instanceof Api.PeerChannel || (peer as any)?.className === "PeerChannel") {
          cId = `-100${(peer as any).channelId}`;
        } else if (peer instanceof Api.PeerChat || (peer as any)?.className === "PeerChat") {
          cId = `-${(peer as any).chatId}`;
        }
        if (cId) {
          const cacheKey = `${cId}:${msg.id}`;
          if (this.processedMsgCache.has(cacheKey)) return;
          this.processedMsgCache.set(cacheKey, Date.now());
        }

        await this.processMessage(msg, groupTitle);
      }, new NewMessage({}));

      this.client.addEventHandler(async (update: any) => {
        if (!this.isRunning) return;
        try {
          if (update instanceof Api.UpdateNewChannelMessage || update instanceof Api.UpdateNewMessage) {
            if (update.message instanceof Api.Message) {
              const msg = update.message;
              const peer = msg.peerId;
              let cId = "";
              if (peer instanceof Api.PeerChannel || (peer as any)?.className === "PeerChannel") {
                cId = `-100${(peer as any).channelId}`;
              } else if (peer instanceof Api.PeerChat || (peer as any)?.className === "PeerChat") {
                cId = `-${(peer as any).chatId}`;
              }
              if (cId) {
                const cacheKey = `${cId}:${msg.id}`;
                if (this.processedMsgCache.has(cacheKey)) return;
                this.processedMsgCache.set(cacheKey, Date.now());
              }
              await this.processMessage(msg);
            }
          }
        } catch (_) {}
      }, new Raw({}));
    } catch (e) {
      console.error(`[Account #${this.accountId}] Failed to register event handler:`, e);
    }
  }

  public startBackgroundSync() {
    this.stopBackgroundSync();

    if (this.client && this.isConnected) {
      this.client
        .getDialogs({ limit: 40 })
        .then((dialogs) => {
          for (const d of dialogs) {
            if (d.message && d.id) {
              this.processedMsgCache.set(`${Number(d.id)}:${d.message.id}`, Date.now());
            }
          }
        })
        .catch(() => {});
    }

    this.keepAliveTimer = setInterval(async () => {
      if (!this.client || !this.isConnected || !this.isRunning) return;
      try {
        await this.client.getDialogs({ limit: 10 });
      } catch (err: any) {
        if (this.isAuthError(err)) {
          this.handleSessionRevoked(err?.message || "SESSION_REVOKED");
        }
      }
    }, 25000);

    this.syncTimer = setInterval(async () => {
      if (!this.client || !this.isConnected || !this.isRunning || this.isSyncing) return;
      this.isSyncing = true;

      try {
        const dialogs = await this.client.getDialogs({ limit: 35 });
        if (!dialogs || dialogs.length === 0) return;

        for (const d of dialogs) {
          if (!this.isRunning || !this.isConnected || !this.client) break;
          if (!d.isGroup) continue;

          const msg = d.message;
          if (!msg || !msg.id) continue;

          const chatId = Number(d.id);
          const cacheKey = `${chatId}:${msg.id}`;

          if (this.processedMsgCache.has(cacheKey)) continue;
          this.processedMsgCache.set(cacheKey, Date.now());

          if (this.processedMsgCache.size > 5000) {
            const keys = Array.from(this.processedMsgCache.keys());
            for (let i = 0; i < 500; i++) {
              this.processedMsgCache.delete(keys[i]);
            }
          }

          await this.processMessage(msg, d.title);

          if (d.unreadCount && d.unreadCount > 1) {
            try {
              const extraMsgs = await this.client.getMessages(d.inputEntity, {
                limit: Math.min(d.unreadCount, 5),
              });
              if (extraMsgs && extraMsgs.length > 0) {
                for (const em of extraMsgs) {
                  if (!em || !em.id) continue;
                  const eKey = `${chatId}:${em.id}`;
                  if (this.processedMsgCache.has(eKey)) continue;
                  this.processedMsgCache.set(eKey, Date.now());
                  await this.processMessage(em, d.title);
                }
              }
            } catch (_) {}
          }
        }
      } catch (err: any) {
        if (this.isAuthError(err)) {
          this.handleSessionRevoked(err?.message || "SESSION_REVOKED");
        }
      } finally {
        this.isSyncing = false;
      }
    }, 2500);
  }

  public stopBackgroundSync() {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  public async forwardMessage(
    recipientUsername: string,
    fromChatId: number,
    messageId: number,
    rawMessage?: any
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.client || !this.isConnected) {
      throw new Error("Telegram client is not connected.");
    }

    try {
      const cleanUsername = recipientUsername.startsWith("@") ? recipientUsername : `@${recipientUsername}`;
      const recipientEntity = await this.client.getInputEntity(cleanUsername);

      if (rawMessage && typeof rawMessage.forwardTo === "function") {
        try {
          await rawMessage.forwardTo(recipientEntity);
          return { success: true };
        } catch (fwdErr: any) {
          console.warn(`[Account #${this.accountId}] rawMessage.forwardTo fallback:`, fwdErr?.message || fwdErr);
        }
      }

      await this.client.forwardMessages(recipientEntity, {
        messages: [messageId],
        fromPeer: fromChatId,
      });

      return { success: true };
    } catch (err: any) {
      console.error(`[Account #${this.accountId}] Failed forward #${messageId} to ${recipientUsername}:`, err);
      if (this.isAuthError(err)) {
        this.handleSessionRevoked(err?.message || "SESSION_REVOKED");
      }
      let errStr = err.message || String(err);
      if (errStr.includes("FLOOD_WAIT")) {
        errStr = "FLOOD_WAIT";
      }
      return { success: false, error: errStr };
    }
  }

  public async getDialogGroups(): Promise<Array<{ id: number; chatId: number; title: string; username: string | null; membersCount: number }>> {
    if (!this.client || !this.isConnected) {
      return [];
    }

    try {
      const dialogs = await this.client.getDialogs({ limit: 200 });
      const groups = dialogs.filter((d) => {
        if (d.isGroup) return true;
        if (d.isChannel) {
          const entity = d.entity as any;
          return entity?.megagroup || entity?.gigagroup || entity?.broadcast === false;
        }
        return false;
      });

      return groups.map((g, idx) => {
        const entity = g.entity as any;
        let membersCount = 0;
        if (entity) {
          if (typeof entity.participantsCount === "number") {
            membersCount = entity.participantsCount;
          } else if (typeof entity.participants_count === "number") {
            membersCount = entity.participants_count;
          }
        }
        let username = null;
        if (entity?.username) {
          username = entity.username.startsWith("@") ? entity.username : `@${entity.username}`;
        }

        return {
          id: idx + 1,
          chatId: Number(g.id),
          title: g.title || "مجموعة تيليجرام",
          username,
          membersCount,
        };
      });
    } catch (err: any) {
      console.error(`[Account #${this.accountId}] Failed to fetch dialogs:`, err);
      if (this.isAuthError(err)) {
        this.handleSessionRevoked(err?.message || "SESSION_REVOKED");
      }
      return [];
    }
  }
}

export class TelegramAccountManager {
  private instances: Map<number, AccountTelegramService> = new Map();
  private onIncomingMessageCallback?: (data: IncomingMessagePayload) => Promise<void>;

  public setOnIncomingMessage(cb: (data: IncomingMessagePayload) => Promise<void>) {
    this.onIncomingMessageCallback = cb;
    for (const service of this.instances.values()) {
      service.setOnIncomingMessage(cb);
    }
  }

  public getService(accountId?: number): AccountTelegramService {
    const resolvedId = accountId ?? db.getDefaultAccountId();
    let instance = this.instances.get(resolvedId);
    if (!instance) {
      instance = new AccountTelegramService(resolvedId);
      if (this.onIncomingMessageCallback) {
        instance.setOnIncomingMessage(this.onIncomingMessageCallback);
      }
      this.instances.set(resolvedId, instance);
    }
    return instance;
  }

  public async autoConnectAll(accountIds: number[]): Promise<void> {
    await Promise.all(
      accountIds.map(async (id) => {
        const svc = this.getService(id);
        const connected = await svc.autoConnect();
        if (connected) {
          try {
            const dialogGroups = await svc.getDialogGroups();
            if (dialogGroups.length > 0) {
              db.syncMonitoredGroups(dialogGroups, id);
            }
          } catch (err) {
            console.error(`[Account #${id}] Auto group sync error:`, err);
          }
        }
      })
    );
  }

  public async reconnectRunningAccounts(accountIds: number[]): Promise<void> {
    for (const id of accountIds) {
      const rec = db.getAccountRecord(id);
      const svc = this.getService(id);
      if (rec.should_run && svc.hasSession() && (!svc.isConnected || !svc.client)) {
        console.log(`[Auto-Reconnect] Account #${id} disconnected while active. Reconnecting...`);
        try {
          await svc.autoConnect();
        } catch (e) {
          console.error(`[Auto-Reconnect] Account #${id} failed:`, e);
        }
      }
    }
  }

  public removeService(accountId: number) {
    const svc = this.instances.get(accountId);
    if (svc) {
      svc.clearSession();
      this.instances.delete(accountId);
    } else {
      const sessionFile = path.join(DATA_DIR, `telegram_session_${accountId}.json`);
      if (fs.existsSync(sessionFile)) {
        try {
          fs.unlinkSync(sessionFile);
        } catch (_) {}
      }
    }
  }

  public anyConnected(): boolean {
    for (const svc of this.instances.values()) {
      if (svc.isConnected) return true;
    }
    return false;
  }

  public anyRunning(): boolean {
    for (const svc of this.instances.values()) {
      if (svc.isRunning) return true;
    }
    return false;
  }
}

export const telegramManager = new TelegramAccountManager();
export const telegramService = telegramManager.getService(1);
