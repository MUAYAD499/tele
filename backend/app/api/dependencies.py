from typing import Optional
from fastapi import Header, Query, Depends
from sqlalchemy.orm import Session

from backend.app.database import get_db
from backend.app.config import settings
from backend.app.models.account import TelegramAccount
from backend.app.models.keyword import Keyword
from backend.app.models.recipient import Recipient
from backend.app.models.settings import SystemSetting
from backend.app.services.arabic_normalizer import arabic_normalizer

DEFAULT_KEYWORDS = ["يحل", "يسوي", "فاهم", "يشرح", "يعرف", "مختص", "واجب", "تكليف", "مشروع"]
DEFAULT_RECIPIENTS = ["@topmark1st", "@tamkeenco3", "@m_9q6"]


def seed_account_defaults(db: Session, account_id: int, clone_from_account_id: Optional[int] = None):
    """Seeds default keywords, recipients, and settings for a new account workspace."""
    if clone_from_account_id:
        src_kws = db.query(Keyword).filter(Keyword.account_id == clone_from_account_id).all()
        for k in src_kws:
            db.add(Keyword(
                account_id=account_id,
                keyword=k.keyword,
                normalized_keyword=k.normalized_keyword,
                enabled=k.enabled,
                matched_count=0
            ))
        src_recs = db.query(Recipient).filter(Recipient.account_id == clone_from_account_id).all()
        for r in src_recs:
            db.add(Recipient(
                account_id=account_id,
                username=r.username,
                enabled=r.enabled,
                forwarded_count=0
            ))
    else:
        if db.query(Keyword).filter(Keyword.account_id == account_id).count() == 0:
            for kw in DEFAULT_KEYWORDS:
                db.add(Keyword(
                    account_id=account_id,
                    keyword=kw,
                    normalized_keyword=arabic_normalizer.normalize(kw),
                    enabled=True
                ))
        if db.query(Recipient).filter(Recipient.account_id == account_id).count() == 0:
            for rec in DEFAULT_RECIPIENTS:
                db.add(Recipient(account_id=account_id, username=rec, enabled=True))

    defaults_settings = [
        ("FORWARD_DELAY", str(settings.FORWARD_DELAY), "Rate delay between forwards"),
        ("MONITOR_MODE", settings.MONITOR_MODE, "ALL or SELECTED"),
        ("TIMEZONE", settings.TIMEZONE, "Timezone"),
        ("LOG_LEVEL", settings.LOG_LEVEL, "Log level"),
        ("MAX_RETRY_ATTEMPTS", str(settings.MAX_RETRY_ATTEMPTS), "Max forward retries"),
    ]
    for key, val, desc in defaults_settings:
        exists = db.query(SystemSetting).filter(
            SystemSetting.account_id == account_id,
            SystemSetting.key == key
        ).first()
        if not exists:
            db.add(SystemSetting(account_id=account_id, key=key, value=val, description=desc))

    db.commit()


def get_account_id(
    x_account_id: Optional[str] = Header(None, alias="X-Account-Id"),
    account_id: Optional[int] = Query(None),
    db: Session = Depends(get_db),
) -> int:
    """Resolves active account ID from X-Account-Id header or query parameter, falling back to first account."""
    candidate = None
    if account_id is not None:
        candidate = account_id
    elif x_account_id:
        try:
            candidate = int(x_account_id)
        except ValueError:
            candidate = None

    if candidate is not None:
        exists = db.query(TelegramAccount.id).filter(TelegramAccount.id == candidate).first()
        if exists:
            return candidate

    first = db.query(TelegramAccount.id).order_by(TelegramAccount.id.asc()).first()
    if first:
        return first[0]

    # Ensure account #1 exists if DB was empty
    acc = TelegramAccount(id=1, label="الحساب الرئيسي #1", should_run=True)
    db.add(acc)
    db.commit()
    seed_account_defaults(db, 1)
    return 1
