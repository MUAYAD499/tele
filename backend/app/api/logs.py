from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session
from sqlalchemy import desc
from typing import List, Optional

from backend.app.database import get_db
from backend.app.api.auth import get_current_user
from backend.app.api.dependencies import get_account_id
from backend.app.models.log import ForwardLog
from backend.app.schemas.schemas import LogResponse

router = APIRouter(prefix="/api/logs", tags=["Logs & History"])


@router.get("", response_model=List[LogResponse])
async def list_logs(
    status: Optional[str] = None,
    recipient: Optional[str] = None,
    keyword: Optional[str] = None,
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    query = db.query(ForwardLog).filter(ForwardLog.account_id == account_id)

    if status and status != "ALL":
        query = query.filter(ForwardLog.status == status)

    if recipient:
        query = query.filter(ForwardLog.recipient == recipient)

    if keyword:
        query = query.filter(ForwardLog.matched_keywords.contains(keyword))

    return query.order_by(desc(ForwardLog.timestamp)).offset(offset).limit(limit).all()


@router.delete("")
async def clear_logs(
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    db.query(ForwardLog).filter(ForwardLog.account_id == account_id).delete(synchronize_session=False)
    db.commit()
    return {"success": True, "message": "تم مسح السجلات بنجاح"}
