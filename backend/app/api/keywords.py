from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session
from typing import List

from backend.app.database import get_db
from backend.app.api.auth import get_current_user
from backend.app.api.dependencies import get_account_id, DEFAULT_KEYWORDS
from backend.app.models.keyword import Keyword
from backend.app.schemas.schemas import KeywordCreate, KeywordUpdate, KeywordResponse
from backend.app.services.arabic_normalizer import arabic_normalizer
from backend.app.services.telegram_client import telegram_manager

router = APIRouter(prefix="/api/keywords", tags=["Keywords Management"])


@router.get("", response_model=List[KeywordResponse])
async def list_keywords(
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    keywords = db.query(Keyword).filter(Keyword.account_id == account_id).order_by(Keyword.id.asc()).all()
    if not keywords:
        for kw in DEFAULT_KEYWORDS:
            db.add(Keyword(
                account_id=account_id,
                keyword=kw,
                normalized_keyword=arabic_normalizer.normalize(kw),
                enabled=True
            ))
        db.commit()
        keywords = db.query(Keyword).filter(Keyword.account_id == account_id).order_by(Keyword.id.asc()).all()
    return keywords


@router.post("", response_model=KeywordResponse, status_code=status.HTTP_201_CREATED)
async def create_keyword(
    payload: KeywordCreate,
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    raw_kw = payload.keyword.strip()
    if not raw_kw:
        raise HTTPException(status_code=400, detail="الكلمة المفتاحية لا يمكن أن تكون فارغة")

    normalized = arabic_normalizer.normalize(raw_kw)

    existing = db.query(Keyword).filter(
        Keyword.account_id == account_id,
        Keyword.keyword == raw_kw
    ).first()
    if existing:
        raise HTTPException(status_code=400, detail="الكلمة المفتاحية موجودة مسبقاً")

    new_kw = Keyword(
        account_id=account_id,
        keyword=raw_kw,
        normalized_keyword=normalized,
        enabled=True
    )
    db.add(new_kw)
    db.commit()
    db.refresh(new_kw)
    telegram_manager.get_service(account_id).refresh_cache()
    return new_kw


@router.put("/{keyword_id}", response_model=KeywordResponse)
async def update_keyword(
    keyword_id: int,
    payload: KeywordUpdate,
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    kw = db.query(Keyword).filter(
        Keyword.id == keyword_id,
        Keyword.account_id == account_id
    ).first()
    if not kw:
        raise HTTPException(status_code=404, detail="الكلمة المفتاحية غير موجودة")

    if payload.keyword is not None:
        new_raw = payload.keyword.strip()
        if not new_raw:
            raise HTTPException(status_code=400, detail="الكلمة المفتاحية لا يمكن أن تكون فارغة")
        kw.keyword = new_raw
        kw.normalized_keyword = arabic_normalizer.normalize(new_raw)

    if payload.enabled is not None:
        kw.enabled = payload.enabled

    db.commit()
    db.refresh(kw)
    telegram_manager.get_service(account_id).refresh_cache()
    return kw


@router.delete("/{keyword_id}", status_code=status.HTTP_200_OK)
async def delete_keyword(
    keyword_id: int,
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    kw = db.query(Keyword).filter(
        Keyword.id == keyword_id,
        Keyword.account_id == account_id
    ).first()
    if not kw:
        raise HTTPException(status_code=404, detail="الكلمة المفتاحية غير موجودة")

    db.delete(kw)
    db.commit()
    telegram_manager.get_service(account_id).refresh_cache()
    return {"success": True, "message": "تم حذف الكلمة المفتاحية بنجاح"}
