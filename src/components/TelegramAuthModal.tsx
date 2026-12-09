import React, { useState, useEffect } from "react";
import {
  Bot,
  CheckCircle2,
  AlertCircle,
  X,
  ArrowRight,
  RotateCw,
  ShieldCheck,
  RefreshCw
} from "lucide-react";
import { api } from "../api/client";
import { SystemStatus, TelegramAccountProfile } from "../types";

interface TelegramAuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  accountId: number;
  accountLabel?: string;
  isConnected?: boolean;
  accountProfile?: TelegramAccountProfile | null;
  status?: SystemStatus | null;
  onSuccess: () => void;
}

export const TelegramAuthModal: React.FC<TelegramAuthModalProps> = ({
  isOpen,
  onClose,
  accountId,
  accountLabel,
  isConnected,
  accountProfile,
  status,
  onSuccess
}) => {
  const effectiveConnected = isConnected ?? status?.is_connected ?? false;
  const effectiveProfile = accountProfile ?? status?.account ?? null;

  const [step, setStep] = useState<"PHONE" | "CODE" | "2FA" | "CONNECTED">(
    effectiveConnected ? "CONNECTED" : "PHONE"
  );
  const [phone, setPhone] = useState(effectiveProfile?.phone || "");
  const [phoneCodeHash, setPhoneCodeHash] = useState<string>("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setStep(effectiveConnected ? "CONNECTED" : "PHONE");
      setPhone(effectiveProfile?.phone || "");
      setPhoneCodeHash("");
      setCode("");
      setPassword("");
      setError(null);
      setInfoMessage(null);
    }
  }, [isOpen, accountId, effectiveConnected]);

  if (!isOpen) return null;

  const handleRequestCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!phone.trim()) return;
    setLoading(true);
    setError(null);
    setInfoMessage(null);
    try {
      const res = await api.requestTelegramCode(phone.trim(), accountId);
      const hash = res.phone_code_hash || (res as any).phoneCodeHash;
      if (hash) {
        setPhoneCodeHash(hash);
      }
      setInfoMessage(res.message || "تم إرسال رمز تسجيل الدخول بنجاح.");
      setStep("CODE");
    } catch (err: any) {
      setError(err.message || "فشل إرسال رمز تسجيل الدخول عبر تيليجرام");
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!code.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.verifyTelegramCode(
        code.trim(),
        undefined,
        phone.trim(),
        phoneCodeHash || undefined,
        accountId
      );
      if (res.status === "2fa_required" || res.requires_2fa) {
        setError(null);
        setStep("2FA");
        return;
      }
      if (res.success || res.status === "connected" || res.status === "RUNNING") {
        setStep("CONNECTED");
        onSuccess();
      } else {
        setError(res.error || res.message || "رمز التحقق غير صحيح");
      }
    } catch (err: any) {
      if (
        err.requires_2fa ||
        err.status === "2fa_required" ||
        (err.message && (err.message.includes("2FA") || err.message.includes("Password needed")))
      ) {
        setError(null);
        setStep("2FA");
      } else {
        setError(err.message || "رمز التحقق غير صحيح أو منتهي الصلاحية");
      }
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.verifyTelegramPassword(password.trim(), accountId);
      if (res.success || res.status === "connected" || res.status === "RUNNING") {
        setStep("CONNECTED");
        onSuccess();
      } else {
        setError(res.error || res.message || "كلمة مرور التحقق بخطوتين (2FA) غير صحيحة");
      }
    } catch (err: any) {
      setError(err.message || "كلمة مرور التحقق بخطوتين (2FA) غير صحيحة");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-md p-6 rounded-2xl bg-[#0a0c10] border border-white/10 space-y-5 shadow-2xl">
        <div className="flex items-center justify-between pb-3 border-b border-white/5">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-blue-500/10 text-blue-400 border border-blue-500/20">
              <Bot className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">
                ربط حساب Telegram — {accountLabel || `الحساب #${accountId}`}
              </h3>
              <p className="text-[11px] text-slate-400">
                جلسة MTProto مستقلة تماماً لهذا الحساب
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {error && (
          <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/20 text-red-300 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-red-400 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {infoMessage && (
          <div className="p-3 rounded-xl bg-blue-500/10 border border-blue-500/20 text-blue-300 text-xs flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-blue-400 shrink-0" />
            <span>{infoMessage}</span>
          </div>
        )}

        {step === "PHONE" && (
          <form onSubmit={handleRequestCode} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                رقم الهاتف مع المفتاح الدولي:
              </label>
              <input
                type="text"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="+967730000000"
                className="w-full px-4 py-2.5 rounded-xl bg-[#050608] border border-white/10 text-xs text-white font-mono focus:outline-none focus:border-blue-500/50"
                required
                autoFocus
              />
              <span className="text-[10px] text-slate-400 mt-1.5 block leading-relaxed">
                سيتم حفظ الجلسة بشكل مستقل للحساب (#{accountId}) دون التأثير على أي حسابات أخرى مربوطة.
              </span>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white shadow-lg shadow-blue-900/30 transition-all cursor-pointer disabled:opacity-50"
            >
              {loading ? (
                <RotateCw className="w-4 h-4 animate-spin" />
              ) : (
                <>
                  <span>طلب كود التحقق من خوادم Telegram</span>
                  <ArrowRight className="w-4 h-4 rotate-180" />
                </>
              )}
            </button>
          </form>
        )}

        {step === "CODE" && (
          <form onSubmit={handleVerifyCode} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                رمز التحقق الواصل في تطبيق تيليجرام:
              </label>
              <input
                type="text"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="أدخل الرمز المكون من 5 أرقام..."
                className="w-full px-4 py-2.5 rounded-xl bg-[#050608] border border-white/10 text-xs text-white font-mono tracking-widest text-center focus:outline-none focus:border-blue-500/50"
                required
                autoFocus
              />
              <span className="text-[10px] text-slate-400 mt-1.5 block text-center">
                تم إرسال الرمز للرقم: <strong className="text-blue-300 font-mono">{phone}</strong>
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setStep("PHONE");
                  setError(null);
                }}
                className="w-1/3 py-2.5 rounded-xl text-xs text-slate-400 hover:text-white hover:bg-white/10 cursor-pointer"
              >
                تغيير الرقم
              </button>
              <button
                type="submit"
                disabled={loading}
                className="w-2/3 flex items-center justify-center gap-2 py-2.5 rounded-xl text-xs bg-emerald-500 text-slate-950 hover:bg-emerald-400 transition-all cursor-pointer disabled:opacity-50 font-bold"
              >
                {loading ? <RotateCw className="w-4 h-4 animate-spin" /> : <span>التحقق من الكود وحفظ الجلسة</span>}
              </button>
            </div>
          </form>
        )}

        {step === "2FA" && (
          <form onSubmit={handleVerifyPassword} className="space-y-4">
            <div className="p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-300 text-xs flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-amber-400 shrink-0" />
              <span>الحساب محمي بالتحقق بخطوتين (2FA Password).</span>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-1.5">
                كلمة مرور التحقق بخطوتين (2FA Password):
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="أدخل كلمة مرور 2FA الخاصة بحسابك..."
                className="w-full px-4 py-2.5 rounded-xl bg-[#050608] border border-white/10 text-xs text-white focus:outline-none focus:border-blue-500/50"
                required
                autoFocus
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl text-xs bg-emerald-500 text-slate-950 hover:bg-emerald-400 transition-all cursor-pointer disabled:opacity-50 font-bold"
            >
              {loading ? <RotateCw className="w-4 h-4 animate-spin" /> : <span>تأكيد 2FA وإنشاء Session دائم</span>}
            </button>
          </form>
        )}

        {step === "CONNECTED" && (
          <div className="text-center py-4 space-y-4">
            <div className="w-12 h-12 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 flex items-center justify-center mx-auto shadow-[0_0_15px_rgba(16,185,129,0.4)]">
              <CheckCircle2 className="w-6 h-6" />
            </div>
            <div>
              <h4 className="text-sm font-bold text-white">
                الحساب متصل بخوادم Telegram بنجاح!
              </h4>
              {effectiveProfile && (
                <p className="text-xs font-mono text-blue-300 mt-1">
                  {effectiveProfile.username ? `@${effectiveProfile.username}` : effectiveProfile.first_name}
                  {effectiveProfile.phone ? ` · ${effectiveProfile.phone}` : ""}
                </p>
              )}
              <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
                تم حفظ جلسة هذا الحساب بشكل مستقل في التخزين الدائم.
              </p>
            </div>

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setStep("PHONE");
                  setPhone("");
                  setError(null);
                }}
                className="flex-1 inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-xs font-medium bg-white/5 text-slate-300 hover:bg-white/10 border border-white/10 transition-all cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>إعادة ربط برقم آخر</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                className="flex-1 py-2.5 rounded-xl text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700 transition-all cursor-pointer"
              >
                العودة إلى لوحة الحساب
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
