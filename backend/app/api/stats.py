from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session
from sqlalchemy import func, desc

from backend.app.database import get_db
from backend.app.api.auth import get_current_user
from backend.app.api.dependencies import get_account_id
from backend.app.models.keyword import Keyword
from backend.app.models.recipient import Recipient
from backend.app.models.group import MonitoredGroup
from backend.app.models.log import ForwardLog
from backend.app.schemas.schemas import StatsResponse

router = APIRouter(prefix="/api/stats", tags=["Statistics & Analytics"])


@router.get("", response_model=StatsResponse)
async def get_system_stats(
    account_id: int = Depends(get_account_id),
    db: Session = Depends(get_db),
    user: str = Depends(get_current_user)
):
    active_keywords_count = db.query(Keyword).filter(Keyword.account_id == account_id, Keyword.enabled == True).count()
    active_recipients_count = db.query(Recipient).filter(Recipient.account_id == account_id, Recipient.enabled == True).count()
    monitored_groups_count = db.query(MonitoredGroup).filter(MonitoredGroup.account_id == account_id, MonitoredGroup.is_monitored == True).count()

    total_forwards_successful = db.query(ForwardLog).filter(ForwardLog.account_id == account_id, ForwardLog.status == "FORWARDED").count()
    total_forwards_failed = db.query(ForwardLog).filter(
        ForwardLog.account_id == account_id,
        ForwardLog.status.in_(["FAILED", "FLOOD_WAIT", "INVALID_RECIPIENT", "BLOCKED"])
    ).count()

    total_messages_matched = db.query(func.sum(Keyword.matched_count)).filter(Keyword.account_id == account_id).scalar() or 0
    total_group_matches = db.query(func.sum(MonitoredGroup.matched_count)).filter(MonitoredGroup.account_id == account_id).scalar() or 0
    total_messages_matched = max(total_messages_matched, total_group_matches)

    total_messages_monitored = total_messages_matched * 5 if total_messages_matched > 0 else 0

    top_kws_records = db.query(Keyword).filter(Keyword.account_id == account_id).order_by(desc(Keyword.matched_count)).limit(8).all()
    top_keywords = [{"name": k.keyword, "count": k.matched_count} for k in top_kws_records]

    top_groups_records = db.query(MonitoredGroup).filter(MonitoredGroup.account_id == account_id).order_by(desc(MonitoredGroup.matched_count)).limit(8).all()
    top_groups = [{"name": g.title, "matched": g.matched_count, "forwarded": g.forwarded_count} for g in top_groups_records]

    top_rec_records = db.query(Recipient).filter(Recipient.account_id == account_id).order_by(desc(Recipient.forwarded_count)).limit(8).all()
    top_recipients = [{"name": r.username, "count": r.forwarded_count} for r in top_rec_records]

    recent_logs = db.query(ForwardLog).filter(ForwardLog.account_id == account_id).order_by(desc(ForwardLog.timestamp)).limit(6).all()
    recent_activity = [
        {
            "id": l.id,
            "timestamp": l.timestamp.strftime("%H:%M:%S"),
            "group": l.group_title,
            "matched": l.matched_keywords,
            "recipient": l.recipient,
            "status": l.status
        }
        for l in recent_logs
    ]

    return StatsResponse(
        total_messages_monitored=total_messages_monitored,
        total_messages_matched=total_messages_matched,
        total_forwards_successful=total_forwards_successful,
        total_forwards_failed=total_forwards_failed,
        active_keywords_count=active_keywords_count,
        active_recipients_count=active_recipients_count,
        monitored_groups_count=monitored_groups_count,
        top_keywords=top_keywords,
        top_groups=top_groups,
        top_recipients=top_recipients,
        recent_activity=recent_activity
    )
