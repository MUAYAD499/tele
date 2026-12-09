import os
import json
from typing import List
from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from backend.app.database import get_db
from backend.app.config import settings
from backend.app.api.auth import get_current_user
from backend.app.api.dependencies import seed_account_defaults
from backend.app.models.account import TelegramAccount
from backend.app.models.keyword import Keyword
from backend.app.models.recipient import Recipient
from backend.app.models.group import MonitoredGroup
from backend.app.models.log import ForwardLog
from backend.app.models.message import ProcessedMessage
from backend.app.models.settings import SystemSetting
from backend.app.schemas.schemas import AccountCreate, AccountRename, AccountSummaryResponse
from backend.app.services.telegram_client import telegram_manager

router = APIRouter(prefix="/api/accounts", tags=["Accounts Management"])


def build_account_summary(db: Session, acc: TelegramAccount) -> dict:
    svc = telegram_manager.get_service(acc.id)
    mode_setting = db.query(SystemSetting).filter(
        SystemSetting.account_id == acc.id,
        SystemSetting.key == "MONITOR_MODE"
    ).first()
    monitor_mode = mode_setting.value if mode_setting else settings.MONITOR_MODE

    me_info = svc.me_info
    if not me_info and acc.me_info_json:
        try:
            me_info = json.loads(acc.me_info_json)
        except Exception:
            me_info = None

    is_connected = bool(svc.client and svc.client.is_connected())
    session_exists = os.path.exists(svc.session_file) or me_info is not None

    active_kw = db.query(Keyword).filter(Keyword.account_id == acc.id, Keyword.enabled == True).count()
    active_rec = db.query(Recipient).filter(Recipient.account_id == acc.id, Recipient.enabled == True).count()
    monitored_grp = db.query(MonitoredGroup).filter(MonitoredGroup.account_id == acc.id, MonitoredGroup.is_monitored == True).count()
    total_fwd = db.query(ForwardLog).filter(ForwardLog.account_id == acc.id, ForwardLog.status == "FORWARDED").count()

    return {
        "id": acc.id,
        "label": acc.label,
        "status": "RUNNING" if (is_connected and svc.is_running) else svc.status,
        "is_connected": is_connected,
        "is_running": svc.is_running,
        "session_exists": session_exists,
        "account": me_info,
        "monitor_mode": monitor_mode,
        "active_keywords_count": active_kw,
        "active_recipients_count": active_rec,
        "monitored_groups_count": monitored_grp,
        "total_forwards_successful": total_fwd,
        "last_error": svc.last_error,
        "created_at": acc.created_at,
    }


@router.get("", response_model=List[AccountSummaryResponse])
async def list_accounts(
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    accounts = db.query(TelegramAccount).order_by(TelegramAccount.id.asc()).all()
    if not accounts:
        default_acc = TelegramAccount(id=1, label="الحساب الرئيسي #1", should_run=True)
        db.add(default_acc)
        db.commit()
        db.refresh(default_acc)
        seed_account_defaults(db, 1)
        accounts = [default_acc]
    return [build_account_summary(db, acc) for acc in accounts]


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_account(
    payload: AccountCreate = AccountCreate(),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    new_acc = TelegramAccount(label=(payload.label or "").strip() or "حساب تيليجرام جديد", should_run=True)
    db.add(new_acc)
    db.commit()
    db.refresh(new_acc)

    if not payload.label or not payload.label.strip():
        new_acc.label = f"حساب تيليجرام #{new_acc.id}"
        db.commit()
        db.refresh(new_acc)

    seed_account_defaults(db, new_acc.id, clone_from_account_id=payload.clone_from_account_id)
    telegram_manager.get_service(new_acc.id)
    return {"success": True, "account": build_account_summary(db, new_acc)}


@router.patch("/{account_id}")
@router.put("/{account_id}")
async def rename_account(
    account_id: int,
    payload: AccountRename,
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    acc = db.query(TelegramAccount).filter(TelegramAccount.id == account_id).first()
    if not acc:
        raise HTTPException(status_code=404, detail="الحساب غير موجود")
    if not payload.label or not payload.label.strip():
        raise HTTPException(status_code=400, detail="اسم الحساب مطلوب")
    acc.label = payload.label.strip()
    db.commit()
    db.refresh(acc)
    return {"success": True, "account": build_account_summary(db, acc)}


@router.delete("/{account_id}")
async def delete_account(
    account_id: int,
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    total = db.query(TelegramAccount).count()
    if total <= 1:
        return JSONResponse(
            status_code=400,
            content={"error": "لا يمكن حذف الحساب الوحيد المتبقي. يمكنك فصل الجلسة أو إضافة حساب جديد أولاً."}
        )
    acc = db.query(TelegramAccount).filter(TelegramAccount.id == account_id).first()
    if not acc:
        raise HTTPException(status_code=404, detail="الحساب غير موجود")

    await telegram_manager.remove_service(account_id)

    db.query(Keyword).filter(Keyword.account_id == account_id).delete(synchronize_session=False)
    db.query(Recipient).filter(Recipient.account_id == account_id).delete(synchronize_session=False)
    db.query(MonitoredGroup).filter(MonitoredGroup.account_id == account_id).delete(synchronize_session=False)
    db.query(ForwardLog).filter(ForwardLog.account_id == account_id).delete(synchronize_session=False)
    db.query(ProcessedMessage).filter(ProcessedMessage.account_id == account_id).delete(synchronize_session=False)
    db.query(SystemSetting).filter(SystemSetting.account_id == account_id).delete(synchronize_session=False)
    db.delete(acc)
    db.commit()
    return {"success": True, "message": "تم حذف الحساب وجلسته بنجاح"}


@router.post("/{account_id}/disconnect")
async def disconnect_account(
    account_id: int,
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    acc = db.query(TelegramAccount).filter(TelegramAccount.id == account_id).first()
    if not acc:
        raise HTTPException(status_code=404, detail="الحساب غير موجود")
    svc = telegram_manager.get_service(account_id)
    await svc.disconnect_and_clear_session()
    db.refresh(acc)
    return {
        "success": True,
        "message": "تم فصل جلسة تيليجرام لهذا الحساب مع الاحتفاظ بإعداداته",
        "account": build_account_summary(db, acc)
    }


@router.post("/{account_id}/start")
async def start_account(
    account_id: int,
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    acc = db.query(TelegramAccount).filter(TelegramAccount.id == account_id).first()
    if not acc:
        raise HTTPException(status_code=404, detail="الحساب غير موجود")
    svc = telegram_manager.get_service(account_id)
    res = await svc.connect_and_start()
    db.refresh(acc)
    res["account"] = build_account_summary(db, acc)
    return res


@router.post("/{account_id}/stop")
async def stop_account(
    account_id: int,
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    acc = db.query(TelegramAccount).filter(TelegramAccount.id == account_id).first()
    if not acc:
        raise HTTPException(status_code=404, detail="الحساب غير موجود")
    svc = telegram_manager.get_service(account_id)
    res = await svc.stop()
    db.refresh(acc)
    res["account"] = build_account_summary(db, acc)
    return res


@router.post("/{account_id}/restart")
async def restart_account(
    account_id: int,
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    acc = db.query(TelegramAccount).filter(TelegramAccount.id == account_id).first()
    if not acc:
        raise HTTPException(status_code=404, detail="الحساب غير موجود")
    svc = telegram_manager.get_service(account_id)
    res = await svc.restart()
    db.refresh(acc)
    res["account"] = build_account_summary(db, acc)
    return res
