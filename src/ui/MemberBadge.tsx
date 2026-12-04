import "../styles/member-badge.css";

export function MemberBadge() {
  return (
    <span className="member-badge" aria-label="VIP 会员" role="img">
      <span className="member-badge-mark" aria-hidden="true" />
      VIP
    </span>
  );
}
