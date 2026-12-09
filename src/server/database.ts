import fs from "fs";
import path from "path";

export interface DBKeyword {
  id: number;
  keyword: string;
  normalized_keyword: string;
  enabled: boolean;
  matched_count: number;
  created_at: string;
}

export interface DBRecipient {
  id: number;
  username: string;
  enabled: boolean;
  forwarded_count: number;
  last_forward_at: string | null;
  created_at: string;
}

export interface DBMonitoredGroup {
  id: number;
  chat_id: number;
  title: string;
  username: string | null;
  members_count: number;
  is_monitored: boolean;
  messages_count: number;
  matched_count: number;
  forwarded_count: number;
  last_activity: string | null;
  last_activity_at: string | null;
}

export interface DBForwardLog {
  id: number;
  timestamp: string;
  group_title: string;
  group_id: number;
  sender_name: string;
  sender_id?: number;
  matched_keywords: string;
  recipient: string;
  status: "FORWARDED" | "QUEUED" | "FAILED" | "PROTECTED_CONTENT" | "FLOOD_WAIT" | "SKIPPED";
  message_id: number;
  details?: string;
  text_snippet?: string;
}

export interface DBSettings {
  forward_delay: number;
  retry_attempts: number;
  monitor_mode: "ALL" | "SELECTED";
  timezone: string;
  log_level: string;
  dashboard_username: string;
}

export interface DBMetrics {
  total_messages_monitored: number;
  total_messages_matched: number;
  total_forwards_successful: number;
  total_forwards_failed: number;
}

export interface DatabaseSchema {
  keywords: DBKeyword[];
  recipients: DBRecipient[];
  monitoredGroups: DBMonitoredGroup[];
  forwardLogs: DBForwardLog[];
  settings: DBSettings;
  metrics: DBMetrics;
  dedupKeys: string[];
}

export interface DBAccountRecord {
  id: number;
  label: string;
  should_run: boolean;
  created_at: string;
  data: DatabaseSchema;
}

export interface MultiAccountDatabaseSchema {
  version: 2;
  accounts: DBAccountRecord[];
}

export class JsonDatabase {
  private dbPath: string;
  private store: MultiAccountDatabaseSchema;

  constructor() {
    const dataDir = path.join(process.cwd(), "data");
    if (!fs.existsSync(dataDir)) {
      try {
        fs.mkdirSync(dataDir, { recursive: true });
      } catch (_) {}
    }
    this.dbPath = path.join(dataDir, "database.json");
    this.store = this.loadInitialData();
  }

  private normalizeText(text: string): string {
    return text
      .replace(/[\u064B-\u065F\u0670]/g, "")
      .replace(/\u0640/g, "")
      .replace(/[إأآا]/g, "ا")
      .replace(/ى/g, "ي")
      .replace(/ة/g, "ه")
      .replace(/ؤ/g, "و")
      .replace(/ئ/g, "ي")
      .trim()
      .toLowerCase();
  }

  private getDefaultAccountData(): DatabaseSchema {
    const initialKws = [
      "يحل",
      "يسوي",
      "فاهم",
      "يشرح",
      "يعرف",
      "مختص",
      "واجب",
      "تكليف",
      "مشروع"
    ];

    const initialRecipients = [
      "@topmark1st",
      "@tamkeenco3",
      "@m_9q6"
    ];

    const now = new Date().toISOString();

    return {
      keywords: initialKws.map((kw, idx) => ({
        id: idx + 1,
        keyword: kw,
        normalized_keyword: this.normalizeText(kw),
        enabled: true,
        matched_count: 0,
        created_at: now
      })),
      recipients: initialRecipients.map((rec, idx) => ({
        id: idx + 1,
        username: rec,
        enabled: true,
        forwarded_count: 0,
        last_forward_at: null,
        created_at: now
      })),
      monitoredGroups: [],
      forwardLogs: [],
      settings: {
        forward_delay: 2.0,
        retry_attempts: 3,
        monitor_mode: "ALL",
        timezone: "Asia/Aden",
        log_level: "INFO",
        dashboard_username: "admin"
      },
      metrics: {
        total_messages_monitored: 0,
        total_messages_matched: 0,
        total_forwards_successful: 0,
        total_forwards_failed: 0
      },
      dedupKeys: []
    };
  }

  private hydrateAccountData(partial: Partial<DatabaseSchema> | undefined): DatabaseSchema {
    const defaults = this.getDefaultAccountData();
    return {
      keywords: partial?.keywords || defaults.keywords,
      recipients: partial?.recipients || defaults.recipients,
      monitoredGroups: partial?.monitoredGroups || defaults.monitoredGroups,
      forwardLogs: partial?.forwardLogs || defaults.forwardLogs,
      settings: { ...defaults.settings, ...(partial?.settings || {}) },
      metrics: { ...defaults.metrics, ...(partial?.metrics || {}) },
      dedupKeys: partial?.dedupKeys || []
    };
  }

  private loadInitialData(): MultiAccountDatabaseSchema {
    try {
      if (fs.existsSync(this.dbPath)) {
        const raw = fs.readFileSync(this.dbPath, "utf-8");
        const parsed = JSON.parse(raw);

        // Version 2 multi-account store
        if (parsed && parsed.version === 2 && Array.isArray(parsed.accounts) && parsed.accounts.length > 0) {
          const accounts: DBAccountRecord[] = parsed.accounts.map((acc: any, idx: number) => ({
            id: Number(acc.id) || idx + 1,
            label: acc.label || `حساب تيليجرام #${Number(acc.id) || idx + 1}`,
            should_run: acc.should_run !== undefined ? Boolean(acc.should_run) : true,
            created_at: acc.created_at || new Date().toISOString(),
            data: this.hydrateAccountData(acc.data)
          }));
          return { version: 2, accounts };
        }

        // Migrate legacy v1 single-account database.json into Account #1
        const migrated: MultiAccountDatabaseSchema = {
          version: 2,
          accounts: [
            {
              id: 1,
              label: "الحساب الرئيسي #1",
              should_run: true,
              created_at: new Date().toISOString(),
              data: this.hydrateAccountData(parsed)
            }
          ]
        };
        this.save(migrated);
        return migrated;
      }
    } catch (err) {
      console.error("[Database] Error loading existing DB, initializing default:", err);
    }

    const fresh: MultiAccountDatabaseSchema = {
      version: 2,
      accounts: [
        {
          id: 1,
          label: "الحساب الرئيسي #1",
          should_run: true,
          created_at: new Date().toISOString(),
          data: this.getDefaultAccountData()
        }
      ]
    };
    this.save(fresh);
    return fresh;
  }

  private save(storeToSave?: MultiAccountDatabaseSchema) {
    try {
      const s = storeToSave || this.store;
      for (const acc of s.accounts) {
        if (acc.data.dedupKeys.length > 2000) {
          acc.data.dedupKeys = acc.data.dedupKeys.slice(-2000);
        }
        if (acc.data.forwardLogs.length > 1000) {
          acc.data.forwardLogs = acc.data.forwardLogs.slice(0, 1000);
        }
      }
      fs.writeFileSync(this.dbPath, JSON.stringify(s, null, 2), "utf-8");
    } catch (err) {
      console.error("[Database] Failed to write database.json:", err);
    }
  }

  // --- Account Management ---
  public getDefaultAccountId(): number {
    return this.store.accounts[0]?.id ?? 1;
  }

  public getAccountIds(): number[] {
    return this.store.accounts.map((a) => a.id);
  }

  public getAccountRecords(): DBAccountRecord[] {
    return this.store.accounts;
  }

  public getAccountRecord(accountId?: number): DBAccountRecord {
    const targetId = accountId ?? this.getDefaultAccountId();
    let rec = this.store.accounts.find((a) => a.id === targetId);
    if (!rec) {
      rec = this.store.accounts[0];
    }
    if (!rec) {
      rec = {
        id: 1,
        label: "الحساب الرئيسي #1",
        should_run: true,
        created_at: new Date().toISOString(),
        data: this.getDefaultAccountData()
      };
      this.store.accounts.push(rec);
      this.save();
    }
    return rec;
  }

  public hasAccount(accountId: number): boolean {
    return this.store.accounts.some((a) => a.id === accountId);
  }

  public createAccount(label?: string, cloneFromAccountId?: number): DBAccountRecord {
    const nextId =
      this.store.accounts.length > 0
        ? Math.max(...this.store.accounts.map((a) => a.id)) + 1
        : 1;

    let data = this.getDefaultAccountData();
    if (cloneFromAccountId && this.hasAccount(cloneFromAccountId)) {
      const source = this.getAccountRecord(cloneFromAccountId).data;
      const now = new Date().toISOString();
      data = {
        ...this.getDefaultAccountData(),
        keywords: source.keywords.map((k, idx) => ({
          ...k,
          id: idx + 1,
          matched_count: 0,
          created_at: now
        })),
        recipients: source.recipients.map((r, idx) => ({
          ...r,
          id: idx + 1,
          forwarded_count: 0,
          last_forward_at: null,
          created_at: now
        })),
        settings: { ...source.settings }
      };
    }

    const newRecord: DBAccountRecord = {
      id: nextId,
      label: (label && label.trim()) || `حساب تيليجرام #${nextId}`,
      should_run: true,
      created_at: new Date().toISOString(),
      data
    };

    this.store.accounts.push(newRecord);
    this.save();
    return newRecord;
  }

  public updateAccountLabel(accountId: number, label: string): DBAccountRecord | null {
    const rec = this.store.accounts.find((a) => a.id === accountId);
    if (!rec) return null;
    if (label && label.trim()) {
      rec.label = label.trim();
      this.save();
    }
    return rec;
  }

  public setAccountShouldRun(accountId: number, shouldRun: boolean) {
    const rec = this.store.accounts.find((a) => a.id === accountId);
    if (rec) {
      rec.should_run = shouldRun;
      this.save();
    }
  }

  public deleteAccount(accountId: number): { success: boolean; error?: string } {
    if (this.store.accounts.length <= 1) {
      return { success: false, error: "لا يمكن حذف الحساب الوحيد المتبقي. يمكنك فصل جلسة الحساب أو إضافة حساب جديد أولاً." };
    }
    const idx = this.store.accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) {
      return { success: false, error: "الحساب غير موجود" };
    }
    this.store.accounts.splice(idx, 1);
    this.save();
    return { success: true };
  }

  private getData(accountId?: number): DatabaseSchema {
    return this.getAccountRecord(accountId).data;
  }

  // --- Keywords ---
  public getKeywords(accountId?: number): DBKeyword[] {
    return this.getData(accountId).keywords;
  }

  public addKeyword(keyword: string, accountId?: number): DBKeyword {
    const data = this.getData(accountId);
    const clean = keyword.trim();
    const existing = data.keywords.find(
      (k) => k.keyword.toLowerCase() === clean.toLowerCase()
    );
    if (existing) return existing;

    const newId = data.keywords.length > 0 ? Math.max(...data.keywords.map((k) => k.id)) + 1 : 1;
    const item: DBKeyword = {
      id: newId,
      keyword: clean,
      normalized_keyword: this.normalizeText(clean),
      enabled: true,
      matched_count: 0,
      created_at: new Date().toISOString()
    };
    data.keywords.push(item);
    this.save();
    return item;
  }

  public updateKeyword(id: number, updates: Partial<DBKeyword>, accountId?: number): DBKeyword | null {
    const data = this.getData(accountId);
    const kw = data.keywords.find((k) => k.id === id);
    if (!kw) return null;
    if (updates.keyword !== undefined) {
      kw.keyword = updates.keyword.trim();
      kw.normalized_keyword = this.normalizeText(kw.keyword);
    }
    if (updates.enabled !== undefined) kw.enabled = updates.enabled;
    if (updates.matched_count !== undefined) kw.matched_count = updates.matched_count;
    this.save();
    return kw;
  }

  public deleteKeyword(id: number, accountId?: number): boolean {
    const data = this.getData(accountId);
    const idx = data.keywords.findIndex((k) => k.id === id);
    if (idx === -1) return false;
    data.keywords.splice(idx, 1);
    this.save();
    return true;
  }

  public incrementKeywordMatch(keywordStr: string, accountId?: number) {
    const data = this.getData(accountId);
    const kw = data.keywords.find(
      (k) => k.keyword.toLowerCase() === keywordStr.toLowerCase() || k.normalized_keyword === this.normalizeText(keywordStr)
    );
    if (kw) {
      kw.matched_count += 1;
      this.save();
    }
  }

  // --- Recipients ---
  public getRecipients(accountId?: number): DBRecipient[] {
    return this.getData(accountId).recipients;
  }

  public addRecipient(username: string, accountId?: number): DBRecipient {
    const data = this.getData(accountId);
    let clean = username.trim();
    if (!clean.startsWith("@")) clean = `@${clean}`;

    const existing = data.recipients.find(
      (r) => r.username.toLowerCase() === clean.toLowerCase()
    );
    if (existing) return existing;

    const newId = data.recipients.length > 0 ? Math.max(...data.recipients.map((r) => r.id)) + 1 : 1;
    const item: DBRecipient = {
      id: newId,
      username: clean,
      enabled: true,
      forwarded_count: 0,
      last_forward_at: null,
      created_at: new Date().toISOString()
    };
    data.recipients.push(item);
    this.save();
    return item;
  }

  public updateRecipient(id: number, updates: Partial<DBRecipient>, accountId?: number): DBRecipient | null {
    const data = this.getData(accountId);
    const rec = data.recipients.find((r) => r.id === id);
    if (!rec) return null;
    if (updates.username !== undefined) {
      let u = updates.username.trim();
      if (!u.startsWith("@")) u = `@${u}`;
      rec.username = u;
    }
    if (updates.enabled !== undefined) rec.enabled = updates.enabled;
    if (updates.forwarded_count !== undefined) rec.forwarded_count = updates.forwarded_count;
    if (updates.last_forward_at !== undefined) rec.last_forward_at = updates.last_forward_at;
    this.save();
    return rec;
  }

  public deleteRecipient(id: number, accountId?: number): boolean {
    const data = this.getData(accountId);
    const idx = data.recipients.findIndex((r) => r.id === id);
    if (idx === -1) return false;
    data.recipients.splice(idx, 1);
    this.save();
    return true;
  }

  public recordForwardSuccess(username: string, accountId?: number) {
    const data = this.getData(accountId);
    const clean = username.startsWith("@") ? username : `@${username}`;
    const rec = data.recipients.find((r) => r.username.toLowerCase() === clean.toLowerCase());
    if (rec) {
      rec.forwarded_count += 1;
      rec.last_forward_at = new Date().toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    }
    data.metrics.total_forwards_successful += 1;
    this.save();
  }

  public recordForwardFailure(accountId?: number) {
    const data = this.getData(accountId);
    data.metrics.total_forwards_failed += 1;
    this.save();
  }

  // --- Monitored Groups ---
  public getMonitoredGroups(accountId?: number): DBMonitoredGroup[] {
    return this.getData(accountId).monitoredGroups;
  }

  public syncMonitoredGroups(
    dialogGroups: Array<{ chatId: number; title: string; username: string | null; membersCount: number }>,
    accountId?: number
  ): DBMonitoredGroup[] {
    const data = this.getData(accountId);
    const currentMap = new Map(data.monitoredGroups.map((g) => [g.chat_id, g]));
    const updated: DBMonitoredGroup[] = [];

    dialogGroups.forEach((dg, idx) => {
      const existing = currentMap.get(dg.chatId);
      if (existing) {
        existing.title = dg.title;
        existing.username = dg.username;
        existing.members_count = dg.membersCount || existing.members_count || 0;
        updated.push(existing);
      } else {
        updated.push({
          id: idx + 1,
          chat_id: dg.chatId,
          title: dg.title,
          username: dg.username,
          members_count: dg.membersCount || 0,
          is_monitored: true,
          messages_count: 0,
          matched_count: 0,
          forwarded_count: 0,
          last_activity: null,
          last_activity_at: null,
        });
      }
    });

    data.monitoredGroups = updated;
    this.save();
    return data.monitoredGroups;
  }

  public updateGroup(id: number, updates: Partial<DBMonitoredGroup>, accountId?: number): DBMonitoredGroup | null {
    const data = this.getData(accountId);
    const grp = data.monitoredGroups.find((g) => g.id === id);
    if (!grp) return null;
    if (updates.is_monitored !== undefined) grp.is_monitored = updates.is_monitored;
    this.save();
    return grp;
  }

  public recordGroupMessage(chatId: number, chatTitle: string, matched: boolean, accountId?: number) {
    const data = this.getData(accountId);
    data.metrics.total_messages_monitored += 1;
    if (matched) {
      data.metrics.total_messages_matched += 1;
    }

    const chatIdStr = String(chatId);
    let grp = data.monitoredGroups.find((g) => String(g.chat_id) === chatIdStr || String(g.chat_id).endsWith(chatIdStr.replace(/^-100|-/, "")));
    const nowIso = new Date().toISOString();
    const nowStr = new Date().toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    if (grp) {
      grp.messages_count = (grp.messages_count || 0) + 1;
      if (matched) grp.matched_count = (grp.matched_count || 0) + 1;
      grp.last_activity = nowStr;
      grp.last_activity_at = nowIso;
      if (chatTitle && chatTitle !== "مجموعة تيليجرام" && (!grp.title || grp.title === "مجموعة تيليجرام")) {
        grp.title = chatTitle;
      }
    } else {
      grp = {
        id: data.monitoredGroups.length + 1,
        chat_id: chatId,
        title: chatTitle && chatTitle !== "مجموعة تيليجرام" ? chatTitle : "مجموعة تيليجرام",
        username: null,
        members_count: 0,
        is_monitored: true,
        messages_count: 1,
        matched_count: matched ? 1 : 0,
        forwarded_count: 0,
        last_activity: nowStr,
        last_activity_at: nowIso,
      };
      data.monitoredGroups.push(grp);
    }
    this.save();
  }

  public recordGroupForward(chatId: number, accountId?: number) {
    const data = this.getData(accountId);
    const chatIdStr = String(chatId);
    const grp = data.monitoredGroups.find((g) => String(g.chat_id) === chatIdStr || String(g.chat_id).endsWith(chatIdStr.replace(/^-100|-/, "")));
    if (grp) {
      grp.forwarded_count = (grp.forwarded_count || 0) + 1;
      this.save();
    }
  }

  // --- Forward Logs ---
  public getForwardLogs(accountId?: number): DBForwardLog[] {
    return this.getData(accountId).forwardLogs;
  }

  public addForwardLog(log: Omit<DBForwardLog, "id" | "timestamp">, accountId?: number): DBForwardLog {
    const data = this.getData(accountId);
    const newId = data.forwardLogs.length > 0 ? data.forwardLogs[0].id + 1 : 1;
    const now = new Date();
    const timestamp = now.toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

    const newLog: DBForwardLog = {
      id: newId,
      timestamp,
      ...log
    };
    data.forwardLogs.unshift(newLog);
    this.save();
    return newLog;
  }

  public clearLogs(accountId?: number) {
    const data = this.getData(accountId);
    data.forwardLogs = [];
    this.save();
  }

  // --- Settings ---
  public getSettings(accountId?: number): DBSettings {
    return this.getData(accountId).settings;
  }

  public updateSettings(updates: Partial<DBSettings>, accountId?: number): DBSettings {
    const data = this.getData(accountId);
    data.settings = { ...data.settings, ...updates };
    this.save();
    return data.settings;
  }

  // --- Metrics ---
  public getMetrics(accountId?: number): DBMetrics {
    return this.getData(accountId).metrics;
  }

  // --- Deduplication ---
  public isDuplicate(key: string, accountId?: number): boolean {
    return this.getData(accountId).dedupKeys.includes(key);
  }

  public addDedupKey(key: string, accountId?: number) {
    const data = this.getData(accountId);
    if (!data.dedupKeys.includes(key)) {
      data.dedupKeys.push(key);
      this.save();
    }
  }
}

export const db = new JsonDatabase();
