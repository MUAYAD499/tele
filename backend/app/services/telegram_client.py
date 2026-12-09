import os
import json
import shutil
import asyncio
import logging
from typing import Optional, List, Dict, Any, Set
from datetime import datetime

from telethon import TelegramClient, events
from telethon.errors import (
    SessionPasswordNeededError,
    PhoneCodeInvalidError,
    PhoneCodeExpiredError,
    PhoneNumberInvalidError,
    PasswordHashInvalidError,
    FloodWaitError
)

from backend.app.config import settings
from backend.app.database import SessionLocal
from backend.app.models.account import TelegramAccount
from backend.app.models.keyword import Keyword
from backend.app.models.recipient import Recipient
from backend.app.models.group import MonitoredGroup
from backend.app.models.log import ForwardLog
from backend.app.models.message import ProcessedMessage
from backend.app.models.settings import SystemSetting
from backend.app.services.keyword_matcher import keyword_matcher

logger = logging.getLogger("telegram_userbot")
logging.basicConfig(level=getattr(logging, settings.LOG_LEVEL, logging.INFO))


class AccountTelegramService:
    def __init__(self, account_id: int = 1):
        self.account_id = account_id
        self.api_id = settings.TELEGRAM_API_ID
        self.api_hash = settings.TELEGRAM_API_HASH

        self.data_dir = os.getenv("DATA_DIR", settings.DATA_DIR or "./data")
        base_session_name = os.getenv("TELEGRAM_SESSION_NAME", settings.TELEGRAM_SESSION_NAME or "userbot")
        self.session_name = f"{base_session_name}_{account_id}"

        os.makedirs(self.data_dir, exist_ok=True)
        try:
            os.chmod(self.data_dir, 0o777)
        except Exception:
            pass

        self.session_path = os.path.join(self.data_dir, self.session_name)
        self.session_file = os.path.join(self.data_dir, f"{self.session_name}.session")

        self._check_legacy_session(base_session_name)

        self.client: Optional[TelegramClient] = None
        self.is_running = False
        self.should_run = True
        self.status = "STOPPED"
        self.phone_code_hash: Optional[str] = None
        self.phone_number: Optional[str] = None
        self.last_error: Optional[str] = None
        self.me_info: Optional[Dict[str, Any]] = None
        self._login_state_file = os.path.join(self.data_dir, f"telegram_login_state_{account_id}.json")
        self._handlers_registered = False

        self.cached_keywords: List[str] = []
        self.cached_recipients: List[str] = []
        self.cached_monitored_groups: Dict[int, bool] = {}
        self.cached_monitor_mode: str = "ALL"
        self.processed_ids: Set[str] = set()

        self._load_cached_me_info()

    def _check_legacy_session(self, base_session_name: str):
        """Migrates legacy single-account session files to account #1."""
        if self.account_id != 1:
            return
        try:
            target_file = self.session_file
            for legacy_name in [f"{base_session_name}.session", "userbot.session", "telegram_userbot.session"]:
                legacy_file = os.path.join(self.data_dir, legacy_name)
                if not os.path.exists(target_file) and os.path.exists(legacy_file):
                    logger.info("[Account #1] Migrating legacy session %s -> %s", legacy_file, target_file)
                    shutil.copy2(legacy_file, target_file)
                    break
        except Exception as e:
            logger.warning("[Account #1] Session migration notice: %s", e)

    def _load_cached_me_info(self):
        try:
            db = SessionLocal()
            try:
                acc = db.query(TelegramAccount).filter(TelegramAccount.id == self.account_id).first()
                if acc:
                    self.should_run = acc.should_run
                    if acc.me_info_json:
                        self.me_info = json.loads(acc.me_info_json)
            finally:
                db.close()
        except Exception:
            pass

    def _persist_account_state(self, should_run: Optional[bool] = None, me_info: Optional[Dict[str, Any]] = None):
        try:
            db = SessionLocal()
            try:
                acc = db.query(TelegramAccount).filter(TelegramAccount.id == self.account_id).first()
                if acc:
                    if should_run is not None:
                        acc.should_run = should_run
                    if me_info is not None:
                        acc.me_info_json = json.dumps(me_info, ensure_ascii=False)
                        if acc.label.startswith("حساب تيليجرام") or acc.label.startswith("الحساب الرئيسي"):
                            display = f"@{me_info.get('username')}" if me_info.get("username") else (me_info.get("first_name") or me_info.get("phone"))
                            if display:
                                acc.label = str(display)
                    db.commit()
            finally:
                db.close()
        except Exception as e:
            logger.warning("[Account #%d] Could not persist account state: %s", self.account_id, e)

    def _get_system_setting(self, key: str, default: str = "") -> str:
        try:
            db = SessionLocal()
            try:
                item = db.query(SystemSetting).filter(
                    SystemSetting.account_id == self.account_id,
                    SystemSetting.key == key
                ).first()
                return item.value if item else default
            finally:
                db.close()
        except Exception:
            return default

    def _set_system_setting(self, key: str, value: str, description: str = ""):
        try:
            db = SessionLocal()
            try:
                item = db.query(SystemSetting).filter(
                    SystemSetting.account_id == self.account_id,
                    SystemSetting.key == key
                ).first()
                if not item:
                    db.add(SystemSetting(account_id=self.account_id, key=key, value=value, description=description))
                else:
                    item.value = value
                db.commit()
            finally:
                db.close()
        except Exception as e:
            logger.warning("[Account #%d] Could not set SystemSetting %s: %s", self.account_id, key, e)

    def _save_login_state(self, phone: str, phone_code_hash: str):
        self.phone_number = phone
        self.phone_code_hash = phone_code_hash

        try:
            with open(self._login_state_file, "w", encoding="utf-8") as f:
                json.dump({
                    "phone": phone,
                    "phone_code_hash": phone_code_hash,
                    "timestamp": datetime.utcnow().isoformat()
                }, f)
        except Exception as e:
            logger.warning("[Account #%d] Could not write login state file: %s", self.account_id, e)

        self._set_system_setting("TELEGRAM_PENDING_PHONE", phone, "Pending Telegram Phone")
        self._set_system_setting("TELEGRAM_PENDING_HASH", phone_code_hash, "Pending Telegram Code Hash")

    def _load_login_state(self) -> tuple[Optional[str], Optional[str]]:
        phone = self.phone_number
        phone_code_hash = self.phone_code_hash

        if not phone or not phone_code_hash:
            db_phone = self._get_system_setting("TELEGRAM_PENDING_PHONE", "")
            db_hash = self._get_system_setting("TELEGRAM_PENDING_HASH", "")
            if db_phone:
                phone = db_phone
            if db_hash:
                phone_code_hash = db_hash

        if not phone or not phone_code_hash:
            if os.path.exists(self._login_state_file):
                try:
                    with open(self._login_state_file, "r", encoding="utf-8") as f:
                        data = json.load(f)
                        phone = phone or data.get("phone")
                        phone_code_hash = phone_code_hash or data.get("phone_code_hash")
                except Exception as e:
                    logger.warning("[Account #%d] Could not read login state file: %s", self.account_id, e)

        self.phone_number = phone
        self.phone_code_hash = phone_code_hash
        return phone, phone_code_hash

    def _clear_login_state(self):
        self.phone_code_hash = None
        if os.path.exists(self._login_state_file):
            try:
                os.remove(self._login_state_file)
            except Exception:
                pass
        try:
            db = SessionLocal()
            try:
                db.query(SystemSetting).filter(
                    SystemSetting.account_id == self.account_id,
                    SystemSetting.key.in_(["TELEGRAM_PENDING_PHONE", "TELEGRAM_PENDING_HASH"])
                ).delete(synchronize_session=False)
                db.commit()
            finally:
                db.close()
        except Exception:
            pass

    def refresh_cache(self):
        """Loads this account's active keywords, recipients, monitored groups, and mode into RAM."""
        try:
            db = SessionLocal()
            try:
                kws = db.query(Keyword).filter(
                    Keyword.account_id == self.account_id,
                    Keyword.enabled == True
                ).all()
                self.cached_keywords = [k.keyword for k in kws]

                recs = db.query(Recipient).filter(
                    Recipient.account_id == self.account_id,
                    Recipient.enabled == True
                ).all()
                self.cached_recipients = [r.username for r in recs]

                groups = db.query(MonitoredGroup).filter(
                    MonitoredGroup.account_id == self.account_id
                ).all()
                self.cached_monitored_groups = {g.chat_id: g.is_monitored for g in groups}

                mode_set = db.query(SystemSetting).filter(
                    SystemSetting.account_id == self.account_id,
                    SystemSetting.key == "MONITOR_MODE"
                ).first()
                self.cached_monitor_mode = mode_set.value if mode_set else settings.MONITOR_MODE

                if len(self.processed_ids) == 0:
                    recent_msgs = db.query(ProcessedMessage).filter(
                        ProcessedMessage.account_id == self.account_id
                    ).order_by(ProcessedMessage.id.desc()).limit(1000).all()
                    for m in recent_msgs:
                        self.processed_ids.add(f"{self.account_id}:{m.chat_id}:{m.message_id}:{m.recipient}")

                logger.info(
                    "[Account #%d Cache Refreshed] Keywords: %d | Recipients: %d | Mode: %s",
                    self.account_id, len(self.cached_keywords), len(self.cached_recipients), self.cached_monitor_mode
                )
            finally:
                db.close()
        except Exception as e:
            logger.error("[Account #%d] Error refreshing cache: %s", self.account_id, e)

    async def initialize(self):
        os.makedirs(os.path.dirname(self.session_file), exist_ok=True)
        try:
            os.chmod(os.path.dirname(self.session_file), 0o777)
        except Exception:
            pass

        if not self.client:
            logger.info("[Account #%d] Initializing Telethon client at: %s", self.account_id, self.session_path)
            self.client = TelegramClient(self.session_path, self.api_id, self.api_hash)
            self._register_handlers()
            self.refresh_cache()

    async def ensure_connected(self):
        await self.initialize()
        if not self.client.is_connected():
            for attempt in range(1, 4):
                try:
                    await self.client.connect()
                    break
                except Exception as e:
                    if attempt == 3:
                        raise e
                    await asyncio.sleep(1.0)

    def _register_handlers(self):
        if not self.client or self._handlers_registered:
            return
        self._handlers_registered = True

        @self.client.on(events.NewMessage())
        async def handle_new_message(event):
            if not self.is_running:
                return

            try:
                if not event.is_group:
                    return

                msg = event.message
                if not msg:
                    return

                raw_text = event.raw_text or getattr(msg, "message", "") or ""
                if not raw_text.strip():
                    return

                chat_id = event.chat_id
                message_id = event.id

                if self.cached_monitor_mode == "SELECTED":
                    is_monitored = self.cached_monitored_groups.get(chat_id, False)
                    if not is_monitored:
                        return
                else:
                    is_monitored = self.cached_monitored_groups.get(chat_id, True)
                    if not is_monitored:
                        return

                if not self.cached_keywords:
                    return

                is_match, matched_kws, _ = keyword_matcher.match_message(raw_text, self.cached_keywords)
                if not is_match or not matched_kws:
                    return

                if not self.cached_recipients:
                    return

                sender = await event.get_sender()
                sender_name = getattr(sender, "first_name", "") or ""
                if sender and getattr(sender, "last_name", None):
                    sender_name += f" {sender.last_name}"
                if not sender_name:
                    sender_name = f"@{sender.username}" if sender and getattr(sender, "username", None) else "عضو في المجموعة"

                chat = await event.get_chat()
                group_title = getattr(chat, "title", None) or f"Group_{chat_id}"

                logger.info(
                    "[Account #%d MATCH] Group: '%s' | Sender: '%s' | Matched: %s -> Forwarding to %d recipients",
                    self.account_id, group_title, sender_name, matched_kws, len(self.cached_recipients)
                )

                asyncio.create_task(
                    self._dispatch_instant_forwards(
                        chat_id=chat_id,
                        message_id=message_id,
                        group_title=group_title,
                        sender_name=sender_name,
                        matched_kws=matched_kws,
                        raw_text=raw_text
                    )
                )

            except Exception as e:
                logger.error("[Account #%d] Error in Telegram listener: %s", self.account_id, str(e), exc_info=True)

    async def _dispatch_instant_forwards(
        self,
        chat_id: int,
        message_id: int,
        group_title: str,
        sender_name: str,
        matched_kws: List[str],
        raw_text: str
    ):
        recipients_copy = list(self.cached_recipients)
        tasks = [
            self._forward_to_single_recipient(
                chat_id, message_id, group_title, sender_name, matched_kws, recipient, raw_text
            )
            for recipient in recipients_copy
        ]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _forward_to_single_recipient(
        self,
        chat_id: int,
        message_id: int,
        group_title: str,
        sender_name: str,
        matched_kws: List[str],
        recipient: str,
        raw_text: str
    ):
        dedup_key = f"{self.account_id}:{chat_id}:{message_id}:{recipient}"
        if dedup_key in self.processed_ids:
            return
        self.processed_ids.add(dedup_key)
        if len(self.processed_ids) > 20000:
            self.processed_ids.pop()

        success = False
        error_msg = None
        status = "FAILED"

        try:
            if not self.client or not self.client.is_connected():
                await self.client.connect()

            await self.client.forward_messages(
                entity=recipient,
                messages=message_id,
                from_peer=chat_id
            )
            success = True
            status = "FORWARDED"
            logger.info(">> [Account #%d Forward] Forwarded msg #%s to %s", self.account_id, message_id, recipient)
        except FloodWaitError as e:
            error_msg = f"FloodWait: {e.seconds}s"
            status = "FLOOD_WAIT"
        except Exception as e:
            error_msg = str(e)
            status = "FAILED"
            logger.error("[Account #%d Forward Failed] %s: %s", self.account_id, recipient, e)

        asyncio.create_task(
            self._record_forward_db(
                chat_id=chat_id,
                message_id=message_id,
                group_title=group_title,
                sender_name=sender_name,
                matched_kws=matched_kws,
                recipient=recipient,
                status=status,
                error_msg=error_msg,
                success=success
            )
        )

    async def _record_forward_db(
        self,
        chat_id: int,
        message_id: int,
        group_title: str,
        sender_name: str,
        matched_kws: List[str],
        recipient: str,
        status: str,
        error_msg: Optional[str],
        success: bool
    ):
        try:
            db = SessionLocal()
            try:
                db.add(ForwardLog(
                    account_id=self.account_id,
                    group_title=group_title,
                    chat_id=chat_id,
                    message_id=message_id,
                    sender_name=sender_name,
                    matched_keywords=",".join(matched_kws),
                    recipient=recipient,
                    status=status,
                    error_message=error_msg
                ))

                db.add(ProcessedMessage(
                    account_id=self.account_id,
                    chat_id=chat_id,
                    message_id=message_id,
                    recipient=recipient,
                    status=status
                ))

                rec = db.query(Recipient).filter(
                    Recipient.account_id == self.account_id,
                    Recipient.username == recipient
                ).first()
                if rec and success:
                    rec.forwarded_count += 1
                    rec.last_forward_at = datetime.utcnow()

                grp = db.query(MonitoredGroup).filter(
                    MonitoredGroup.account_id == self.account_id,
                    MonitoredGroup.chat_id == chat_id
                ).first()
                if grp:
                    grp.matched_count += 1
                    if success:
                        grp.forwarded_count += 1
                    grp.last_activity_at = datetime.utcnow()
                else:
                    db.add(MonitoredGroup(
                        account_id=self.account_id,
                        chat_id=chat_id,
                        title=group_title,
                        is_monitored=True,
                        matched_count=1,
                        forwarded_count=1 if success else 0,
                        last_activity_at=datetime.utcnow()
                    ))

                for kw_str in matched_kws:
                    kw_obj = db.query(Keyword).filter(
                        Keyword.account_id == self.account_id,
                        Keyword.keyword == kw_str
                    ).first()
                    if kw_obj:
                        kw_obj.matched_count += 1

                db.commit()
            finally:
                db.close()
        except Exception as e:
            logger.warning("[Account #%d] Could not commit forward log: %s", self.account_id, e)

    async def connect_and_start(self) -> Dict[str, Any]:
        await self.initialize()
        self.refresh_cache()
        self.status = "STARTING"

        has_session_file = os.path.exists(self.session_file)

        try:
            if not self.client.is_connected():
                for attempt in range(1, 4):
                    try:
                        await self.client.connect()
                        break
                    except Exception as conn_err:
                        if attempt == 3:
                            raise conn_err
                        await asyncio.sleep(1.5)

            if await self.client.is_user_authorized():
                me = await self.client.get_me()
                self.me_info = {
                    "id": me.id,
                    "first_name": me.first_name,
                    "last_name": me.last_name,
                    "username": me.username,
                    "phone": me.phone
                }
                self.is_running = True
                self.should_run = True
                self.status = "RUNNING"
                self.last_error = None
                self._set_system_setting("SHOULD_RUN", "true", "24/7 desired running status")
                self._persist_account_state(should_run=True, me_info=self.me_info)
                logger.info("[Account #%d] Session verified & RUNNING as @%s", self.account_id, me.username or me.first_name)
                return {"success": True, "status": "RUNNING", "user": self.me_info}
            else:
                self.status = "STOPPED"
                self.is_running = False
                return {"success": False, "status": "NEEDS_AUTH", "message": "Phone authentication required."}
        except Exception as e:
            logger.error("[Account #%d] Failed to connect: %s", self.account_id, str(e), exc_info=True)
            self.last_error = str(e)
            if has_session_file:
                self.status = "RECONNECTING"
                self.should_run = True
            else:
                self.status = "ERROR"
                self.is_running = False
            return {"success": False, "status": self.status, "error": str(e)}

    async def send_code_request(self, phone: str) -> Dict[str, Any]:
        phone = phone.strip().replace(" ", "").replace("-", "")
        os.makedirs(os.path.dirname(self.session_file), exist_ok=True)

        try:
            await self.ensure_connected()
        except Exception as conn_err:
            return {
                "success": False,
                "status": "error",
                "error": f"فشل الاتصال بخوادم تيليجرام: {str(conn_err)}"
            }

        try:
            res = await self.client.send_code_request(phone)
            self._save_login_state(phone, res.phone_code_hash)
            return {
                "success": True,
                "status": "code_sent",
                "account_id": self.account_id,
                "message": "تم إرسال رمز تسجيل الدخول بنجاح عبر تيليجرام.",
                "phone": phone,
                "phone_code_hash": res.phone_code_hash,
                "phoneCodeHash": res.phone_code_hash,
                "is_code_via_app": getattr(res, "is_code_via_app", True)
            }
        except FloodWaitError as e:
            msg = f"تم حظرك مؤقتاً لتكرار المحاولات (FloodWait): يرجى الانتظار {e.seconds} ثانية."
            return {"success": False, "status": "flood_wait", "error": msg, "wait_seconds": e.seconds}
        except PhoneNumberInvalidError:
            return {"success": False, "status": "error", "error": "رقم الهاتف غير صالح في تيليجرام. تأكد من كتابة المفتاح الدولي كاملاً (مثال: +967xxxxxxxxx)"}
        except Exception as e:
            logger.error("[Account #%d] Failed to send code: %s", self.account_id, e, exc_info=True)
            return {"success": False, "status": "error", "error": str(e)}

    async def sign_in_with_code(
        self,
        code: str,
        password: Optional[str] = None,
        phone: Optional[str] = None,
        phone_code_hash: Optional[str] = None
    ) -> Dict[str, Any]:
        code = str(code).strip()
        await self.ensure_connected()

        saved_phone, saved_hash = self._load_login_state()
        phone = phone or saved_phone
        phone_code_hash = phone_code_hash or saved_hash

        if not phone or not phone_code_hash:
            return {
                "success": False,
                "status": "error",
                "error": "لم يتم العثور على رمز التحقق المسبق (Hash). يرجى طلب إرسال الكود أولاً."
            }

        try:
            await self.client.sign_in(phone, code, phone_code_hash=phone_code_hash)
            me = await self.client.get_me()
            self.me_info = {
                "id": me.id,
                "first_name": me.first_name,
                "last_name": me.last_name,
                "username": me.username,
                "phone": me.phone
            }
            self.is_running = True
            self.should_run = True
            self.status = "RUNNING"
            self.last_error = None
            self._clear_login_state()
            self._set_system_setting("SHOULD_RUN", "true", "24/7 desired running status")
            self._persist_account_state(should_run=True, me_info=self.me_info)
            return {
                "success": True,
                "status": "connected",
                "account_id": self.account_id,
                "message": "تم تسجيل الدخول وربط الحساب بنجاح",
                "user": self.me_info
            }
        except SessionPasswordNeededError:
            if password:
                return await self.sign_in_with_password(password)
            return {
                "success": False,
                "status": "2fa_required",
                "requires_2fa": True,
                "account_id": self.account_id,
                "message": "Password needed"
            }
        except PhoneCodeInvalidError:
            return {"success": False, "status": "invalid_code", "error": "رمز التحقق المدخل غير صحيح (Invalid Code)"}
        except PhoneCodeExpiredError:
            return {"success": False, "status": "expired_code", "error": "رمز التحقق منتهي الصلاحية. يرجى طلب رمز جديد."}
        except FloodWaitError as e:
            return {"success": False, "status": "flood_wait", "error": f"تم حظرك مؤقتاً (FloodWait): يرجى الانتظار {e.seconds} ثانية."}
        except Exception as e:
            if "SessionPasswordNeededError" in type(e).__name__ or "2FA" in str(e):
                return {
                    "success": False,
                    "status": "2fa_required",
                    "requires_2fa": True,
                    "account_id": self.account_id,
                    "message": "Password needed"
                }
            return {"success": False, "status": "error", "error": str(e)}

    async def sign_in_with_password(self, password: str) -> Dict[str, Any]:
        await self.ensure_connected()
        password = str(password).strip()

        try:
            await self.client.sign_in(password=password)
            me = await self.client.get_me()
            self.me_info = {
                "id": me.id,
                "first_name": me.first_name,
                "last_name": me.last_name,
                "username": me.username,
                "phone": me.phone
            }
            self.is_running = True
            self.should_run = True
            self.status = "RUNNING"
            self.last_error = None
            self._clear_login_state()
            self._set_system_setting("SHOULD_RUN", "true", "24/7 desired running status")
            self._persist_account_state(should_run=True, me_info=self.me_info)
            return {
                "success": True,
                "status": "connected",
                "account_id": self.account_id,
                "message": "تم التحقق من كلمة مرور 2FA بنجاح وربط الحساب",
                "user": self.me_info
            }
        except PasswordHashInvalidError:
            return {"success": False, "status": "invalid_password", "error": "كلمة مرور التحقق بخطوتين (2FA) غير صحيحة."}
        except FloodWaitError as e:
            return {"success": False, "status": "flood_wait", "error": f"تم حظرك مؤقتاً (FloodWait): يرجى الانتظار {e.seconds} ثانية."}
        except Exception as e:
            return {"success": False, "status": "error", "error": str(e)}

    async def stop(self):
        self.is_running = False
        self.should_run = False
        self.status = "STOPPED"
        self._set_system_setting("SHOULD_RUN", "false", "24/7 desired running status")
        self._persist_account_state(should_run=False)
        return {"success": True, "status": "STOPPED", "message": "تم إيقاف المراقبة مؤقتاً مع الحفاظ على الجلسة"}

    async def disconnect_and_clear_session(self):
        self.is_running = False
        self.should_run = False
        self.status = "STOPPED"
        self.me_info = None
        if self.client and self.client.is_connected():
            try:
                await self.client.disconnect()
            except Exception:
                pass
        self.client = None
        self._handlers_registered = False
        if os.path.exists(self.session_file):
            try:
                os.remove(self.session_file)
            except Exception:
                pass
        self._clear_login_state()
        self._persist_account_state(should_run=False)
        try:
            db = SessionLocal()
            try:
                acc = db.query(TelegramAccount).filter(TelegramAccount.id == self.account_id).first()
                if acc:
                    acc.me_info_json = None
                    db.commit()
            finally:
                db.close()
        except Exception:
            pass

    async def restart(self):
        self.status = "RECONNECTING"
        self.is_running = False
        try:
            if self.client and self.client.is_connected():
                await self.client.disconnect()
            await asyncio.sleep(1)
            return await self.connect_and_start()
        except Exception as e:
            self.status = "ERROR"
            self.last_error = str(e)
            return {"success": False, "status": "ERROR", "error": str(e)}

    async def check_and_reconnect_once(self):
        db_should_run = self._get_system_setting("SHOULD_RUN", "")
        if db_should_run:
            self.should_run = (db_should_run.lower() == "true")

        if self.should_run and os.path.exists(self.session_file):
            if not self.client or not self.client.is_connected():
                logger.warning("[Auto-Reconnect] Account #%d disconnected while active. Reconnecting...", self.account_id)
                await self.connect_and_start()
            else:
                try:
                    authorized = await self.client.is_user_authorized()
                    if not authorized:
                        self.status = "STOPPED"
                        self.is_running = False
                except Exception as ping_err:
                    logger.warning("[Auto-Reconnect] Account #%d ping failed (%s). Reconnecting...", self.account_id, ping_err)
                    try:
                        await self.client.disconnect()
                    except Exception:
                        pass
                    await self.connect_and_start()

    async def fetch_joined_groups(self) -> List[Dict[str, Any]]:
        if not self.client or not self.client.is_connected():
            return []

        groups = []
        db = SessionLocal()
        try:
            async for dialog in self.client.iter_dialogs():
                if dialog.is_group:
                    chat = dialog.entity
                    chat_id = dialog.id
                    title = dialog.name or getattr(chat, "title", f"Group_{chat_id}")
                    username = getattr(chat, "username", None)
                    members_count = getattr(chat, "participants_count", None)

                    existing = db.query(MonitoredGroup).filter(
                        MonitoredGroup.account_id == self.account_id,
                        MonitoredGroup.chat_id == chat_id
                    ).first()
                    if not existing:
                        existing = MonitoredGroup(
                            account_id=self.account_id,
                            chat_id=chat_id,
                            title=title,
                            username=f"@{username}" if username else None,
                            members_count=members_count or 0,
                            is_monitored=True,
                            last_activity_at=datetime.utcnow()
                        )
                        db.add(existing)
                    else:
                        existing.title = title
                    groups.append({
                        "chat_id": chat_id,
                        "title": title,
                        "is_monitored": existing.is_monitored
                    })
            db.commit()
            self.refresh_cache()
            return groups
        finally:
            db.close()


class TelegramAccountManager:
    def __init__(self):
        self._services: Dict[int, AccountTelegramService] = {}

    def get_service(self, account_id: int = 1) -> AccountTelegramService:
        if account_id not in self._services:
            self._services[account_id] = AccountTelegramService(account_id)
        return self._services[account_id]

    def get_all_account_ids_from_db(self) -> List[int]:
        try:
            db = SessionLocal()
            try:
                rows = db.query(TelegramAccount.id).order_by(TelegramAccount.id.asc()).all()
                return [r[0] for r in rows] or [1]
            finally:
                db.close()
        except Exception:
            return [1]

    async def connect_all(self):
        ids = self.get_all_account_ids_from_db()
        await asyncio.gather(*(self.get_service(acc_id).connect_and_start() for acc_id in ids), return_exceptions=True)

    async def start_auto_reconnect_loop(self):
        logger.info("[Auto-Reconnect Loop] 24/7 multi-account keep-alive loop initiated.")
        while True:
            try:
                await asyncio.sleep(60)
                ids = self.get_all_account_ids_from_db()
                for acc_id in ids:
                    svc = self.get_service(acc_id)
                    await svc.check_and_reconnect_once()
            except asyncio.CancelledError:
                logger.info("[Auto-Reconnect Loop] Background task cancelled.")
                break
            except Exception as e:
                logger.error("[Auto-Reconnect Loop] Error: %s", e)

    async def remove_service(self, account_id: int):
        svc = self._services.pop(account_id, None)
        if svc:
            await svc.disconnect_and_clear_session()

    async def disconnect_all(self):
        for svc in self._services.values():
            if svc.client and svc.client.is_connected():
                try:
                    await svc.client.disconnect()
                except Exception:
                    pass

    def any_connected(self) -> bool:
        return any(bool(s.client and s.client.is_connected()) for s in self._services.values())

    def any_running(self) -> bool:
        return any(s.is_running for s in self._services.values())


telegram_manager = TelegramAccountManager()
telegram_service = telegram_manager.get_service(1)
