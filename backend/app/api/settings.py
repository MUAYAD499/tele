from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from backend.app.database import get_db
from backend.app.api.auth import get_current_user
from backend.app.api.dependencies import get_account_id
from backend.app.config import settings
from backend.app.models.settings import SystemSetting
from backend.app.schemas.schemas import SettingsUpdate
from backend.app.services.telegram_client import telegram_manager

router = APIRouter(prefix="/api/settings", tags=["Settings"])


@router.get("")
async def get_settings(
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    svc = telegram_manager.get_service(account_id)

    def _get(key: str):
        return db.query(SystemSetting).filter(
            SystemSetting.account_id == account_id,
            SystemSetting.key == key
        ).first()

    delay_s = _get("FORWARD_DELAY")
    mode_s = _get("MONITOR_MODE")
    tz_s = _get("TIMEZONE")
    lvl_s = _get("LOG_LEVEL")
    retries_s = _get("MAX_RETRY_ATTEMPTS")

    return {
        "telegram": {
            "api_id": settings.TELEGRAM_API_ID,
            "phone": (svc.me_info.get("phone") if svc.me_info else None) or "",
            "is_connected": bool(svc.client and svc.client.is_connected()),
            "status": svc.status,
            "session_name": f"{svc.session_name}.session"
        },
        "filtering": {
            "matching_rule": "يكفي وجود كلمة مفتاحية واحدة فقط (ANY Keyword)",
            "keyword_threshold": 1,
            "threshold_editable": False,
            "allowed_chat_types": ["Groups (مجموعات فقط)"],
            "ignored_types": ["Private Chats", "Channels", "Bots", "Saved Messages"]
        },
        "forwarding": {
            "forward_delay": float(delay_s.value) if delay_s else settings.FORWARD_DELAY,
            "retry_attempts": int(retries_s.value) if retries_s else settings.MAX_RETRY_ATTEMPTS,
            "forward_method": "MTProto Native Message Forward (يحافظ على الميديا والمعلومات)"
        },
        "monitoring": {
            "monitor_mode": mode_s.value if mode_s else settings.MONITOR_MODE
        },
        "system": {
            "timezone": tz_s.value if tz_s else settings.TIMEZONE,
            "log_level": lvl_s.value if lvl_s else settings.LOG_LEVEL,
            "dashboard_username": settings.DASHBOARD_USERNAME
        }
    }


@router.put("")
async def update_settings(
    payload: SettingsUpdate,
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    updates = {
        "FORWARD_DELAY": str(payload.forward_delay) if payload.forward_delay is not None else None,
        "MAX_RETRY_ATTEMPTS": str(payload.retry_attempts) if payload.retry_attempts is not None else None,
        "MONITOR_MODE": payload.monitor_mode,
        "TIMEZONE": payload.timezone,
        "LOG_LEVEL": payload.log_level,
    }
    for key, val in updates.items():
        if val is None:
            continue
        s = db.query(SystemSetting).filter(
            SystemSetting.account_id == account_id,
            SystemSetting.key == key
        ).first()
        if not s:
            db.add(SystemSetting(account_id=account_id, key=key, value=val))
        else:
            s.value = val

    db.commit()
    telegram_manager.get_service(account_id).refresh_cache()
    return {"success": True, "message": "تم تحديث الإعدادات بنجاح"}
