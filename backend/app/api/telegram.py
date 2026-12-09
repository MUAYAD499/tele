import logging
from fastapi import APIRouter, HTTPException, Depends
from fastapi.responses import JSONResponse

from backend.app.schemas.schemas import (
    TelegramPhoneRequest,
    TelegramCodeRequest,
    TelegramPasswordRequest
)
from backend.app.api.dependencies import get_account_id
from backend.app.services.telegram_client import telegram_manager

logger = logging.getLogger("telegram_api")

router = APIRouter(prefix="/api/telegram", tags=["Telegram Pairing"])


@router.post("/send-code")
@router.post("/request-code")
async def send_code(
    payload: TelegramPhoneRequest,
    resolved_account_id: int = Depends(get_account_id)
):
    try:
        target_id = payload.account_id or resolved_account_id
        svc = telegram_manager.get_service(target_id)
        phone = (payload.phone or "").strip()
        if not phone:
            return JSONResponse(status_code=400, content={"success": False, "error": "رقم الهاتف مطلوب", "detail": "رقم الهاتف مطلوب"})

        res = await svc.send_code_request(phone)
        if not res.get("success"):
            return JSONResponse(
                status_code=400 if res.get("status") != "flood_wait" else 429,
                content={
                    "success": False,
                    "status": res.get("status", "error"),
                    "error": res.get("error", "فشل إرسال رمز تسجيل الدخول"),
                    "detail": res.get("error", "فشل إرسال رمز تسجيل الدخول")
                }
            )
        return res
    except Exception as e:
        logger.error("Exception in send_code: %s", e, exc_info=True)
        return JSONResponse(status_code=400, content={"success": False, "status": "error", "error": str(e), "detail": str(e)})


@router.post("/verify")
@router.post("/verify-code")
async def verify_code(
    payload: TelegramCodeRequest,
    resolved_account_id: int = Depends(get_account_id)
):
    if not payload.code or not payload.code.strip():
        raise HTTPException(status_code=400, detail="رمز التحقق مطلوب (Code is required)")

    target_id = payload.account_id or resolved_account_id
    svc = telegram_manager.get_service(target_id)
    res = await svc.sign_in_with_code(
        code=payload.code.strip(),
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

    if not res.get("success"):
        raise HTTPException(status_code=400, detail=res.get("error", "رمز التحقق غير صحيح أو منتهي الصلاحية"))

    return res


@router.post("/verify-password")
@router.post("/verify-2fa")
async def verify_password(
    payload: TelegramPasswordRequest,
    resolved_account_id: int = Depends(get_account_id)
):
    if not payload.password:
        raise HTTPException(status_code=400, detail="كلمة مرور التحقق بخطوتين مطلوبة")

    target_id = payload.account_id or resolved_account_id
    svc = telegram_manager.get_service(target_id)
    res = await svc.sign_in_with_password(payload.password)
    if not res.get("success"):
        raise HTTPException(status_code=400, detail=res.get("error", "كلمة مرور 2FA غير صحيحة"))

    return res


@router.get("/status")
async def get_status(resolved_account_id: int = Depends(get_account_id)):
    svc = telegram_manager.get_service(resolved_account_id)
    is_connected = bool(svc.client and svc.client.is_connected() and svc.is_running)
    return {
        "account_id": resolved_account_id,
        "is_connected": is_connected,
        "status": svc.status,
        "account": svc.me_info,
        "last_error": svc.last_error
    }
