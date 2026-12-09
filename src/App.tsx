import React, { useState, useEffect, useCallback } from "react";
import { Bot, AlertCircle } from "lucide-react";
import { Navbar } from "./components/Navbar";
import { Sidebar, TabType } from "./components/Sidebar";
import { AccountsView } from "./components/AccountsView";
import { DashboardOverview } from "./components/DashboardOverview";
import { LiveTester } from "./components/LiveTester";
import { KeywordsView } from "./components/KeywordsView";
import { RecipientsView } from "./components/RecipientsView";
import { GroupsView } from "./components/GroupsView";
import { LogsView } from "./components/LogsView";
import { StatsView } from "./components/StatsView";
import { SettingsView } from "./components/SettingsView";
import { ProductionFilesViewer } from "./components/ProductionFilesViewer";
import { TelegramAuthModal } from "./components/TelegramAuthModal";
import { LoginPage } from "./components/LoginPage";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { api, getActiveAccountId, setActiveAccountId } from "./api/client";
import {
  AccountSummary,
  SystemStatus,
  Keyword,
  Recipient,
  MonitoredGroup,
  ForwardLog,
  SystemStats,
  SystemSettings
} from "./types";

export function App() {
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(true);
  const [activeTab, setActiveTab] = useState<TabType>("dashboard");
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isTelegramModalOpen, setIsTelegramModalOpen] = useState(false);
  const [pairTargetAccountId, setPairTargetAccountId] = useState<number>(() => getActiveAccountId());
  const [actionLoading, setActionLoading] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);

  // Multi-Account State
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [activeAccountId, setActiveAccountIdState] = useState<number>(() => getActiveAccountId());

  // Scoped Active-Account State
  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null);
  const [stats, setStats] = useState<SystemStats | null>(null);
  const [keywords, setKeywords] = useState<Keyword[]>([]);
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [groups, setGroups] = useState<MonitoredGroup[]>([]);
  const [logs, setLogs] = useState<ForwardLog[]>([]);
  const [settings, setSettings] = useState<SystemSettings | null>(null);

  const fetchData = useCallback(async () => {
    try {
      const accountsRes = await api.getAccounts().catch(() => []);
      if (accountsRes && accountsRes.length > 0) {
        setAccounts(accountsRes);
        const currentId = getActiveAccountId();
        if (!accountsRes.some((a) => a.id === currentId)) {
          const fallbackId = accountsRes[0].id;
          setActiveAccountId(fallbackId);
          setActiveAccountIdState(fallbackId);
        }
      }

      const [
        statusRes,
        statsRes,
        keywordsRes,
        recipientsRes,
        groupsRes,
        logsRes,
        settingsRes
      ] = await Promise.all([
        api.getStatus().catch(() => null),
        api.getStats().catch(() => null),
        api.getKeywords().catch(() => []),
        api.getRecipients().catch(() => []),
        api.getGroups().catch(() => []),
        api.getLogs().catch(() => []),
        api.getSettings().catch(() => null)
      ]);

      if (statusRes) setSystemStatus(statusRes);
      if (statsRes) setStats(statsRes);
      if (keywordsRes) setKeywords(keywordsRes);
      if (recipientsRes) setRecipients(recipientsRes);
      if (groupsRes) setGroups(groupsRes);
      if (logsRes) setLogs(logsRes);
      if (settingsRes) setSettings(settingsRes);
    } catch (err) {
      console.error("Error refreshing data:", err);
    }
  }, []);

  useEffect(() => {
    const initAuthToken = async () => {
      const existingToken = localStorage.getItem("telegram_auth_token");
      if (!existingToken || existingToken === "preview-token") {
        try {
          const res = await api.getAutoToken().catch(() => null);
          if (res?.access_token) {
            localStorage.setItem("telegram_auth_token", res.access_token);
          } else {
            localStorage.setItem("telegram_auth_token", "jwt-token-telegram-userbot-admin");
          }
        } catch {
          localStorage.setItem("telegram_auth_token", "jwt-token-telegram-userbot-admin");
        }
      }
      fetchData();
    };

    initAuthToken();

    const interval = setInterval(() => {
      fetchData();
    }, 10000);

    return () => clearInterval(interval);
  }, [fetchData]);

  const handleSelectAccount = (accountId: number, navigateToDashboard: boolean = false) => {
    setActiveAccountId(accountId);
    setActiveAccountIdState(accountId);
    setPairTargetAccountId(accountId);
    if (navigateToDashboard) {
      setActiveTab("dashboard");
    }
    fetchData();
  };

  const handleOpenPairModal = (targetAccountId?: number) => {
    setPairTargetAccountId(targetAccountId ?? activeAccountId);
    setIsTelegramModalOpen(true);
  };

  const handleStart = async () => {
    setActionLoading(true);
    setBannerError(null);
    try {
      const res = await api.startSystem();
      await fetchData();
      if (res && (!res.success || res.status === "NEEDS_AUTH")) {
        handleOpenPairModal(activeAccountId);
      }
    } catch (err: any) {
      const msg = err.message || "";
      if (
        msg.includes("تسجيل الدخول") ||
        msg.includes("NEEDS_AUTH") ||
        msg.includes("ربط حساب") ||
        msg.includes("authentication required")
      ) {
        handleOpenPairModal(activeAccountId);
      } else {
        setBannerError(msg || "فشل التشغيل");
      }
    } finally {
      setActionLoading(false);
    }
  };

  const handleStop = async () => {
    setActionLoading(true);
    setBannerError(null);
    try {
      await api.stopSystem();
      await fetchData();
    } catch (err: any) {
      setBannerError(err.message || "فشل الإيقاف");
    } finally {
      setActionLoading(false);
    }
  };

  const handleRestart = async () => {
    setActionLoading(true);
    setBannerError(null);
    try {
      await api.restartSystem();
      await fetchData();
    } catch (err: any) {
      setBannerError(err.message || "فشلت إعادة التشغيل");
    } finally {
      setActionLoading(false);
    }
  };

  const handleLogout = () => {
    localStorage.removeItem("telegram_auth_token");
    setIsAuthenticated(false);
  };

  if (!isAuthenticated) {
    return <LoginPage onLoginSuccess={() => setIsAuthenticated(true)} />;
  }

  const activeAccountObj = accounts.find((a) => a.id === activeAccountId);
  const pairTargetObj = accounts.find((a) => a.id === pairTargetAccountId);

  return (
    <div className="min-h-screen bg-[#050608] text-slate-100 flex flex-col antialiased selection:bg-blue-600 selection:text-white">
      <Navbar
        status={systemStatus}
        accounts={accounts}
        activeAccountId={activeAccountId}
        onSelectAccount={(id) => handleSelectAccount(id, false)}
        onOpenAccountsTab={() => setActiveTab("accounts")}
        onStart={handleStart}
        onStop={handleStop}
        onRestart={handleRestart}
        onOpenTelegramModal={() => handleOpenPairModal(activeAccountId)}
        onLogout={handleLogout}
        onToggleMobileMenu={() => setIsMobileMenuOpen((prev) => !prev)}
        actionLoading={actionLoading}
      />

      <div className="flex-1 flex overflow-hidden">
        <Sidebar
          activeTab={activeTab}
          onTabChange={setActiveTab}
          accounts={accounts}
          activeAccountId={activeAccountId}
          onSelectAccount={(id) => handleSelectAccount(id, false)}
          onAddAccount={() => setActiveTab("accounts")}
          activeKeywordsCount={keywords.filter((k) => k.enabled).length}
          activeRecipientsCount={recipients.filter((r) => r.enabled).length}
          groupsCount={groups.length}
          logsCount={logs.length}
          isOpenMobile={isMobileMenuOpen}
          onCloseMobile={() => setIsMobileMenuOpen(false)}
        />

        <main className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto w-full">
          {/* Active Workspace Context Strip */}
          {activeTab !== "accounts" && activeTab !== "files" && activeAccountObj && (
            <div className="mb-5 px-4 py-2.5 rounded-xl bg-[#0a0c10] border border-white/5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <Bot className="w-4 h-4 text-blue-400 shrink-0" />
                <span className="text-slate-400">الحساب النشط:</span>
                <strong className="text-white truncate">{activeAccountObj.label}</strong>
                <span className="text-slate-600">·</span>
                <span className="font-mono text-slate-400">
                  {activeAccountObj.account?.username
                    ? `@${activeAccountObj.account.username}`
                    : activeAccountObj.account?.phone || `#${activeAccountObj.id}`}
                </span>
              </div>

              <div className="flex items-center gap-3">
                <button
                  onClick={() => handleOpenPairModal(activeAccountId)}
                  className="text-blue-400 hover:text-blue-300 font-medium cursor-pointer whitespace-nowrap"
                >
                  {activeAccountObj.is_connected ? "إدارة الربط" : "ربط برقم هاتف"}
                </button>
                <span className="text-slate-700">|</span>
                <button
                  onClick={() => setActiveTab("accounts")}
                  className="text-slate-300 hover:text-white font-medium cursor-pointer whitespace-nowrap"
                >
                  تبديل / إضافة حساب ({accounts.length})
                </button>
              </div>
            </div>
          )}

          {bannerError && (
            <div className="mb-4 p-3.5 rounded-xl bg-red-500/10 border border-red-500/20 text-red-300 text-xs flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
                <span>{bannerError}</span>
              </div>
              <button onClick={() => setBannerError(null)} className="text-red-400 hover:text-white cursor-pointer">
                ✕
              </button>
            </div>
          )}

          <ErrorBoundary onReset={fetchData}>
            {activeTab === "accounts" && (
              <AccountsView
                accounts={accounts}
                activeAccountId={activeAccountId}
                onSelectAccount={handleSelectAccount}
                onOpenPairModal={handleOpenPairModal}
                onRefresh={fetchData}
              />
            )}

            {activeTab === "dashboard" && (
              <DashboardOverview
                key={`dash-${activeAccountId}`}
                status={systemStatus}
                stats={stats}
                keywords={keywords}
                onNavigateTab={(tab) => setActiveTab(tab)}
                onStart={handleStart}
                onStop={handleStop}
                onRestart={handleRestart}
                actionLoading={actionLoading}
              />
            )}

            {activeTab === "tester" && (
              <LiveTester key={`tester-${activeAccountId}`} onRefreshData={fetchData} />
            )}

            {activeTab === "keywords" && (
              <KeywordsView key={`kw-${activeAccountId}`} keywords={keywords} onRefresh={fetchData} />
            )}

            {activeTab === "recipients" && (
              <RecipientsView key={`rec-${activeAccountId}`} recipients={recipients} onRefresh={fetchData} />
            )}

            {activeTab === "groups" && (
              <GroupsView
                key={`grp-${activeAccountId}`}
                groups={groups}
                monitorMode={systemStatus?.monitor_mode || "ALL"}
                systemStatus={systemStatus}
                onRefresh={fetchData}
                onOpenTelegramModal={() => handleOpenPairModal(activeAccountId)}
              />
            )}

            {activeTab === "logs" && (
              <LogsView key={`logs-${activeAccountId}`} logs={logs} onRefresh={fetchData} />
            )}

            {activeTab === "stats" && (
              <StatsView key={`stats-${activeAccountId}`} stats={stats} />
            )}

            {activeTab === "settings" && (
              <SettingsView
                key={`settings-${activeAccountId}`}
                settings={settings}
                onRefresh={fetchData}
                onOpenTelegramModal={() => handleOpenPairModal(activeAccountId)}
              />
            )}

            {activeTab === "files" && <ProductionFilesViewer />}
          </ErrorBoundary>
        </main>
      </div>

      <TelegramAuthModal
        isOpen={isTelegramModalOpen}
        onClose={() => setIsTelegramModalOpen(false)}
        accountId={pairTargetAccountId}
        accountLabel={pairTargetObj?.label || systemStatus?.account_label}
        isConnected={pairTargetObj?.is_connected ?? systemStatus?.is_connected ?? false}
        accountProfile={pairTargetObj?.account ?? systemStatus?.account ?? null}
        status={systemStatus}
        onSuccess={() => {
          fetchData();
        }}
      />
    </div>
  );
}

export default App;
