import os
import json
from datetime import datetime
from typing import Optional
from pydantic import BaseModel
from fastapi import APIRouter, Depends
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session

from backend.app.database import get_db
from backend.app.api.auth import get_current_user
from backend.app.api.dependencies import get_account_id
from backend.app.config import settings
from backend.app.models.account import TelegramAccount
from backend.app.models.settings import SystemSetting
from backend.app.models.keyword import Keyword
from backend.app.models.recipient import Recipient
from backend.app.models.group import MonitoredGroup
from backend.app.models.log import ForwardLog
from backend.app.models.message import ProcessedMessage
from backend.app.schemas.schemas import (
    SystemStatusResponse,
    TelegramPhoneRequest,
    TelegramCodeRequest,
    TelegramPasswordRequest,
    MessageTestRequest,
    MessageTestResponse
)
from backend.app.services.telegram_client import telegram_manager
from backend.app.services.queue_manager import queue_manager
from backend.app.services.keyword_matcher import keyword_matcher
from backend.app.services.arabic_normalizer import arabic_normalizer

router = APIRouter(prefix="/api/system", tags=["System & Controls"])


class SimulateIncomingRequest(BaseModel):
    text: str
    group_title: Optional[str] = "مجموعة تجريبية"
    sender_name: Optional[str] = "مستخدم تيليجرام"
    message_id: Optional[int] = None


@router.get("/status", response_model=SystemStatusResponse)
async def get_system_status(
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    svc = telegram_manager.get_service(account_id)
    acc = db.query(TelegramAccount).filter(TelegramAccount.id == account_id).first()

    mode_setting = db.query(SystemSetting).filter(
        SystemSetting.account_id == account_id,
        SystemSetting.key == "MONITOR_MODE"
    ).first()
    monitor_mode = mode_setting.value if mode_setting else settings.MONITOR_MODE

    me_info = svc.me_info
    if not me_info and acc and acc.me_info_json:
        try:
            me_info = json.loads(acc.me_info_json)
        except Exception:
            me_info = None

    session_file = f"{svc.session_path}.session"
    session_exists = os.path.exists(session_file) or me_info is not None
    is_connected = bool(svc.client and svc.client.is_connected() and svc.is_running)

    return SystemStatusResponse(
        account_id=account_id,
        account_label=acc.label if acc else f"حساب #{account_id}",
        status="RUNNING" if is_connected else svc.status,
        is_connected=is_connected,
        session_exists=session_exists,
        account=me_info,
        monitor_mode=monitor_mode,
        matching_rule="يكفي وجود كلمة مفتاحية واحدة فقط",
        keyword_threshold=1,
        queue_size=queue_manager.qsize(),
        last_error=svc.last_error
    )


@router.post("/start")
async def start_system(
    account_id: int = Depends(get_account_id),
    user: str = Depends(get_current_user)
):
    svc = telegram_manager.get_service(account_id)
    return await svc.connect_and_start()


@router.post("/stop")
async def stop_system(
    account_id: int = Depends(get_account_id),
    user: str = Depends(get_current_user)
):
    svc = telegram_manager.get_service(account_id)
    return await svc.stop()


@router.post("/restart")
async def restart_system(
    account_id: int = Depends(get_account_id),
    user: str = Depends(get_current_user)
):
    svc = telegram_manager.get_service(account_id)
    return await svc.restart()


@router.post("/telegram/request-code")
@router.post("/telegram/send-code")
async def request_telegram_code(
    payload: TelegramPhoneRequest,
    resolved_account_id: int = Depends(get_account_id)
):
    try:
        target_id = payload.account_id or resolved_account_id
        svc = telegram_manager.get_service(target_id)
        phone = (payload.phone or "").strip()
        if not phone:
            return JSONResponse(status_code=400, content={"success": False, "error": "رقم الهاتف مطلوب", "detail": "رقم الهاتف مطلوب"})
        return await svc.send_code_request(phone)
    except Exception as e:
        return JSONResponse(status_code=400, content={"success": False, "status": "error", "error": str(e), "detail": str(e)})


@router.post("/telegram/verify-code")
@router.post("/telegram/verify")
@router.post("/telegram/login")
async def verify_telegram_code(
    payload: TelegramCodeRequest,
    resolved_account_id: int = Depends(get_account_id)
):
    target_id = payload.account_id or resolved_account_id
    svc = telegram_manager.get_service(target_id)
    res = await svc.sign_in_with_code(
        code=payload.code,
        password=payload.password,
        phone=payload.phone,
        phone_code_hash=payload.phone_code_hash
    )
    if res.get("status") == "2fa_required" or res.get("requires_2fa"):
        return {
            "status": "2fa_required",
            "message": "Password needed",
            "requires_2fa": True,
            "account_id": target_id,
            "success": False
        }
    return res


@router.post("/telegram/verify-2fa")
@router.post("/telegram/verify-password")
async def verify_telegram_2fa(
    payload: TelegramPasswordRequest,
    resolved_account_id: int = Depends(get_account_id)
):
    target_id = payload.account_id or resolved_account_id
    svc = telegram_manager.get_service(target_id)
    return await svc.sign_in_with_password(payload.password)


@router.post("/test-message", response_model=MessageTestResponse)
async def test_message(
    payload: MessageTestRequest,
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    active_kws = [
        k.keyword for k in db.query(Keyword).filter(
            Keyword.account_id == account_id,
            Keyword.enabled == True
        ).all()
    ]
    is_match, matched, normalized = keyword_matcher.match_message(payload.text, active_kws)
    tokens = arabic_normalizer.tokenize(normalized)

    explanation = (
        f"تمت المطابقة بنجاح لاحتواء الرسالة على الكلمات: {', '.join(matched)}"
        if is_match else
        "لم يتم العثور على أي كلمة مفتاحية مفعلة في نص الرسالة."
    )

    return MessageTestResponse(
        raw_text=payload.text,
        normalized_text=normalized,
        tokens=tokens,
        is_match=is_match,
        matched_keywords=matched,
        matching_rule="يكفي وجود كلمة مفتاحية واحدة فقط",
        explanation=explanation
    )


@router.post("/simulate-incoming")
async def simulate_incoming(
    payload: SimulateIncomingRequest,
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    import random
    msg_id = payload.message_id or random.randint(1000, 9999)
    group_title = payload.group_title or "مجموعة تجريبية"
    sender_name = payload.sender_name or "مستخدم تيليجرام"
    chat_id = -10099887766

    active_kws = [
        k.keyword for k in db.query(Keyword).filter(
            Keyword.account_id == account_id,
            Keyword.enabled == True
        ).all()
    ]
    is_match, matched, normalized = keyword_matcher.match_message(payload.text, active_kws)

    grp = db.query(MonitoredGroup).filter(
        MonitoredGroup.account_id == account_id,
        MonitoredGroup.chat_id == chat_id
    ).first()
    if not grp:
        grp = MonitoredGroup(
            account_id=account_id,
            chat_id=chat_id,
            title=group_title,
            is_monitored=True,
            matched_count=1 if is_match else 0,
            last_activity_at=datetime.utcnow()
        )
        db.add(grp)
    else:
        if is_match:
            grp.matched_count += 1
        grp.last_activity_at = datetime.utcnow()

    if not is_match:
        db.commit()
        return {
            "success": True,
            "matched": False,
            "message": "تم فحص الرسالة ولم تطابق أي كلمة مفتاحية مفعلة (تم تجاهلها بسلام).",
            "normalized": normalized
        }

    for kw_str in matched:
        kw_obj = db.query(Keyword).filter(
            Keyword.account_id == account_id,
            Keyword.keyword == kw_str
        ).first()
        if kw_obj:
            kw_obj.matched_count += 1

    active_recipients = db.query(Recipient).filter(
        Recipient.account_id == account_id,
        Recipient.enabled == True
    ).all()

    results = []
    for rec in active_recipients:
        exists = db.query(ProcessedMessage).filter(
            ProcessedMessage.account_id == account_id,
            ProcessedMessage.chat_id == chat_id,
            ProcessedMessage.message_id == msg_id,
            ProcessedMessage.recipient == rec.username
        ).first()
        if exists:
            results.append({"recipient": rec.username, "status": "SKIPPED", "reason": "Deduplication"})
            continue

        db.add(ProcessedMessage(
            account_id=account_id,
            chat_id=chat_id,
            message_id=msg_id,
            recipient=rec.username,
            status="FORWARDED"
        ))
        db.add(ForwardLog(
            account_id=account_id,
            group_title=group_title,
            chat_id=chat_id,
            message_id=msg_id,
            sender_name=sender_name,
            matched_keywords=",".join(matched),
            recipient=rec.username,
            status="FORWARDED"
        ))
        rec.forwarded_count += 1
        rec.last_forward_at = datetime.utcnow()
        grp.forwarded_count += 1
        results.append({"recipient": rec.username, "status": "FORWARDED"})

    db.commit()
    return {
        "success": True,
        "matched": True,
        "matched_keywords": matched,
        "normalized": normalized,
        "recipients_forwarded": results
    }
