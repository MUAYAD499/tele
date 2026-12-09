import React, { useState } from "react";
import {
  Bot,
  Plus,
  Play,
  Square,
  Trash2,
  Edit2,
  LogIn,
  Unplug,
  ArrowLeft,
  CheckCircle2,
  AlertCircle,
  KeyRound,
  Users,
  MessageSquare,
  Send
} from "lucide-react";
import { AccountSummary } from "../types";
import { api } from "../api/client";

interface AccountsViewProps {
  accounts: AccountSummary[];
  activeAccountId: number;
  onSelectAccount: (accountId: number, navigateToDashboard?: boolean) => void;
  onOpenPairModal: (accountId: number) => void;
  onRefresh: () => Promise<void>;
}

export const AccountsView: React.FC<AccountsViewProps> = ({
  accounts,
  activeAccountId,
  onSelectAccount,
  onOpenPairModal,
  onRefresh,
}) => {
  const [newLabel, setNewLabel] = useState("");
  const [cloneSourceId, setCloneSourceId] = useState<string>("");
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const showSuccess = (msg: string) => {
    setSuccessMsg(msg);
    setTimeout(() => setSuccessMsg(null), 3500);
  };

  const handleCreateAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const res = await api.createAccount(
        newLabel.trim() || undefined,
        cloneSourceId ? Number(cloneSourceId) : undefined
      );
      setNewLabel("");
      setCloneSourceId("");
      await onRefresh();
      onSelectAccount(res.account.id, false);
      showSuccess(`تم إنشاء مساحة عمل الحساب "${res.account.label}" بنجاح. يمكنك الآن ربطه برقم هاتف تيليجرام.`);
      onOpenPairModal(res.account.id);
    } catch (err: any) {
      setError(err.message || "فشل إنشاء الحساب الجديد");
    } finally {
      setCreating(false);
    }
  };

  const handleStart = async (acc: AccountSummary) => {
    setBusyId(acc.id);
    setError(null);
    try {
      const res = await api.startAccount(acc.id);
      await onRefresh();
      if (res && (!res.success || res.status === "NEEDS_AUTH")) {
        onOpenPairModal(acc.id);
      } else {
        showSuccess(`تم تشغيل مراقبة الحساب "${acc.label}"`);
      }
    } catch (err: any) {
      const msg = err.message || "";
      if (msg.includes("تسجيل الدخول") || msg.includes("NEEDS_AUTH")) {
        onOpenPairModal(acc.id);
      } else {
        setError(msg || "فشل تشغيل الحساب");
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleStop = async (acc: AccountSummary) => {
    setBusyId(acc.id);
    setError(null);
    try {
      await api.stopAccount(acc.id);
      await onRefresh();
      showSuccess(`تم إيقاف مراقبة الحساب "${acc.label}" مع حفظ الجلسة`);
    } catch (err: any) {
      setError(err.message || "فشل إيقاف الحساب");
    } finally {
      setBusyId(null);
    }
  };

  const handleDisconnect = async (acc: AccountSummary) => {
    setBusyId(acc.id);
    setError(null);
    try {
      await api.disconnectAccount(acc.id);
      await onRefresh();
      showSuccess(`تم فصل جلسة تيليجرام للحساب "${acc.label}" مع الاحتفاظ بالكلمات والمستلمين`);
    } catch (err: any) {
      setError(err.message || "فشل فصل جلسة الحساب");
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveRename = async (id: number) => {
    if (!editLabel.trim()) return;
    setBusyId(id);
    setError(null);
    try {
      await api.renameAccount(id, editLabel.trim());
      setEditingId(null);
      await onRefresh();
      showSuccess("تم تحديث اسم الحساب بنجاح");
    } catch (err: any) {
      setError(err.message || "فشل تعديل الاسم");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id: number) => {
    setBusyId(id);
    setError(null);
    try {
      await api.deleteAccount(id);
      setConfirmDeleteId(null);
      await onRefresh();
      showSuccess("تم حذف الحساب وجلسته نهائياً");
    } catch (err: any) {
      setError(err.message || "فشل حذف الحساب");
      setConfirmDeleteId(null);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="p-6 rounded-2xl bg-[#0a0c10] border border-white/5 flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5 mb-1.5">
            <div className="p-2 rounded-lg bg-blue-500/10 text-blue-400 border border-blue-500/20">
              <Bot className="w-5 h-5" />
            </div>
            <h2 className="text-base font-bold text-white">
              إدارة حسابات تيليجرام المتعددة (Multi-Account Workspaces)
            </h2>
          </div>
          <p className="text-xs text-slate-400 max-w-2xl leading-relaxed">
            أضف أي عدد من حسابات تيليجرام. يعمل كل حساب بجلسة MTProto مستقلة تماماً، مع لوحة تحكم منفصلة تشمل كلماته المفتاحية، مستلميه، مجموعاته، سجلاته، وإحصائياته الخاصة.
          </p>
        </div>

        <div className="text-xs font-mono text-slate-300 shrink-0 whitespace-nowrap">
          إجمالي الحسابات: <strong className="text-white">{accounts.length}</strong> · النشطة:{" "}
          <strong className="text-emerald-400">{accounts.filter((a) => a.status === "RUNNING").length}</strong>
        </div>
      </div>

      {error && (
        <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/20 text-red-300 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{error}</span>
          </div>
          <button onClick={() => setError(null)} className="text-red-400 hover:text-white cursor-pointer">
            ✕
          </button>
        </div>
      )}

      {successMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Add New Account Form */}
      <form
        onSubmit={handleCreateAccount}
        className="p-5 rounded-2xl bg-[#0a0c10] border border-white/5 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-bold text-white">إضافة حساب تيليجرام جديد</h3>
          <span className="text-[11px] text-slate-500">
            يتم إنشاء جلسة وتخزين بيانات منفصل فور الإضافة
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <input
            id="new-account-label-input"
            type="text"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            placeholder="اسم مميز للحساب (مثال: حساب التسويق 2)..."
            className="px-4 py-2.5 rounded-lg bg-[#050608] border border-white/10 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-blue-500/50"
          />

          <select
            value={cloneSourceId}
            onChange={(e) => setCloneSourceId(e.target.value)}
            className="px-4 py-2.5 rounded-lg bg-[#050608] border border-white/10 text-xs text-slate-200 focus:outline-none focus:border-blue-500/50"
          >
            <option value="">إعدادات افتراضية مستقلة (كلمات ومستلمون افتراضيون)</option>
            {accounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                نسخ الكلمات والمستلمين من: {acc.label}
              </option>
            ))}
          </select>

          <button
            id="create-account-btn"
            type="submit"
            disabled={creating}
            className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white shadow-lg shadow-blue-900/30 transition-all cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <Plus className="w-4 h-4" />
            <span>{creating ? "جاري الإنشاء..." : "إضافة حساب وربطه بتيليجرام"}</span>
          </button>
        </div>
      </form>

      {/* Accounts Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {accounts.map((acc) => {
          const isCurrent = acc.id === activeAccountId;
          const isRunning = acc.status === "RUNNING";
          const isBusy = busyId === acc.id;
          const tgUsername = acc.account?.username ? `@${acc.account.username}` : null;
          const tgName = acc.account
            ? `${acc.account.first_name || ""} ${acc.account.last_name || ""}`.trim()
            : "";

          return (
            <div
              key={acc.id}
              className={`rounded-2xl bg-[#0a0c10] border p-5 flex flex-col justify-between gap-4 transition-all ${
                isCurrent ? "border-blue-500/50 shadow-lg shadow-blue-950/20" : "border-white/10"
              }`}
            >
              {/* Top Section */}
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border ${
                        acc.is_connected
                          ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/20"
                          : "bg-white/5 text-slate-400 border-white/10"
                      }`}
                    >
                      <Bot className="w-5 h-5" />
                    </div>

                    <div className="min-w-0">
                      {editingId === acc.id ? (
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={editLabel}
                            onChange={(e) => setEditLabel(e.target.value)}
                            className="px-2.5 py-1 rounded bg-[#050608] border border-blue-500/40 text-xs text-white focus:outline-none"
                            autoFocus
                          />
                          <button
                            onClick={() => handleSaveRename(acc.id)}
                            disabled={isBusy}
                            className="px-2.5 py-1 rounded bg-blue-600 text-white text-[11px] font-semibold cursor-pointer whitespace-nowrap"
                          >
                            حفظ
                          </button>
                          <button
                            onClick={() => setEditingId(null)}
                            className="px-2 py-1 text-slate-400 hover:text-white text-[11px] cursor-pointer"
                          >
                            إلغاء
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <h3 className="text-sm font-bold text-white truncate">{acc.label}</h3>
                          <button
                            onClick={() => {
                              setEditingId(acc.id);
                              setEditLabel(acc.label);
                            }}
                            className="p-1 rounded text-slate-500 hover:text-white hover:bg-white/5 cursor-pointer"
                            title="إعادة تسمية الحساب"
                          >
                            <Edit2 className="w-3 h-3" />
                          </button>
                        </div>
                      )}

                      <p className="text-[11px] text-slate-400 font-mono mt-0.5 truncate">
                        {acc.is_connected
                          ? `${tgUsername || tgName || "متصل"} · ${acc.account?.phone || `ID #${acc.id}`}`
                          : acc.session_exists
                          ? "جلسة محفوظة (متوقف)"
                          : "غير مربوط بتيليجرام بعد"}
                      </p>
                    </div>
                  </div>

                  {/* Status label */}
                  <div className="flex items-center gap-2 shrink-0">
                    {isCurrent && (
                      <span className="text-[11px] font-semibold text-blue-400 whitespace-nowrap">
                        النشط حالياً
                      </span>
                    )}
                    <span
                      className={`inline-flex items-center gap-1.5 text-[11px] font-mono font-semibold whitespace-nowrap ${
                        isRunning
                          ? "text-emerald-400"
                          : acc.status === "ERROR"
                          ? "text-red-400"
                          : "text-amber-400"
                      }`}
                    >
                      <span
                        className={`w-2 h-2 rounded-full ${
                          isRunning ? "bg-emerald-500" : acc.status === "ERROR" ? "bg-red-500" : "bg-amber-500"
                        }`}
                      />
                      {isRunning ? "RUNNING" : acc.status}
                    </span>
                  </div>
                </div>

                {/* Isolated Account Summary Metadata */}
                <div className="grid grid-cols-4 gap-2 pt-3 border-t border-white/5 text-xs">
                  <div className="p-2.5 rounded-xl bg-[#050608] border border-white/5">
                    <span className="text-[10px] text-slate-500 flex items-center gap-1 mb-0.5">
                      <KeyRound className="w-3 h-3 text-blue-400" />
                      الكلمات
                    </span>
                    <span className="font-mono font-bold text-white">{acc.active_keywords_count}</span>
                  </div>

                  <div className="p-2.5 rounded-xl bg-[#050608] border border-white/5">
                    <span className="text-[10px] text-slate-500 flex items-center gap-1 mb-0.5">
                      <Users className="w-3 h-3 text-emerald-400" />
                      المستلمون
                    </span>
                    <span className="font-mono font-bold text-white">{acc.active_recipients_count}</span>
                  </div>

                  <div className="p-2.5 rounded-xl bg-[#050608] border border-white/5">
                    <span className="text-[10px] text-slate-500 flex items-center gap-1 mb-0.5">
                      <MessageSquare className="w-3 h-3 text-purple-400" />
                      المجموعات
                    </span>
                    <span className="font-mono font-bold text-white">{acc.monitored_groups_count}</span>
                  </div>

                  <div className="p-2.5 rounded-xl bg-[#050608] border border-white/5">
                    <span className="text-[10px] text-slate-500 flex items-center gap-1 mb-0.5">
                      <Send className="w-3 h-3 text-orange-400" />
                      التحويلات
                    </span>
                    <span className="font-mono font-bold text-white">{acc.total_forwards_successful}</span>
                  </div>
                </div>
              </div>

              {/* Actions */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-white/5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    onClick={() => onSelectAccount(acc.id, true)}
                    className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap shrink-0 ${
                      isCurrent
                        ? "bg-blue-600 text-white hover:bg-blue-700"
                        : "bg-white/10 text-white hover:bg-white/15"
                    }`}
                  >
                    <span>فتح لوحة الحساب</span>
                    <ArrowLeft className="w-3.5 h-3.5" />
                  </button>

                  {isRunning ? (
                    <button
                      onClick={() => handleStop(acc)}
                      disabled={isBusy}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-red-500/10 text-red-400 hover:bg-red-500/20 border border-red-500/20 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <Square className="w-3.5 h-3.5 fill-current" />
                      <span>إيقاف</span>
                    </button>
                  ) : (
                    <button
                      onClick={() => handleStart(acc)}
                      disabled={isBusy}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-emerald-500 text-slate-950 hover:bg-emerald-400 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" />
                      <span>تشغيل</span>
                    </button>
                  )}

                  <button
                    onClick={() => {
                      onSelectAccount(acc.id, false);
                      onOpenPairModal(acc.id);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-white/5 text-slate-200 hover:text-white hover:bg-white/10 border border-white/10 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <LogIn className="w-3.5 h-3.5 text-blue-400" />
                    <span>{acc.is_connected ? "تغيير / ربط تيليجرام" : "ربط تيليجرام"}</span>
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  {acc.session_exists && (
                    <button
                      onClick={() => handleDisconnect(acc)}
                      disabled={isBusy}
                      className="p-2 rounded-lg text-slate-400 hover:text-amber-400 hover:bg-amber-500/10 transition-colors cursor-pointer disabled:opacity-50"
                      title="فصل جلسة تيليجرام فقط"
                    >
                      <Unplug className="w-4 h-4" />
                    </button>
                  )}

                  {accounts.length > 1 && (
                    confirmDeleteId === acc.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          onClick={() => handleDelete(acc.id)}
                          disabled={isBusy}
                          className="px-2.5 py-1.5 rounded-lg bg-red-600 text-white text-[11px] font-semibold cursor-pointer whitespace-nowrap"
                        >
                          تأكيد الحذف
                        </button>
                        <button
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-2 py-1.5 text-slate-400 hover:text-white text-[11px] cursor-pointer"
                        >
                          إلغاء
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => setConfirmDeleteId(acc.id)}
                        disabled={isBusy}
                        className="p-2 rounded-lg text-slate-400 hover:text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer disabled:opacity-50"
                        title="حذف الحساب"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
