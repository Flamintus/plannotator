import { Switch } from '../components/SoundRow';
import type { InboxExperimentalSettings } from '../api';

/** Settings → Capabilities → Experimental: the switch of comments that stay after Send (experimental "persistent-comments"). */
export function PersistentCommentsRows({ experimental, onToggle }: { experimental: InboxExperimentalSettings | null; onToggle?: (next: boolean, feature: 'persistent_comments') => void }) {
  const persistent = experimental?.persistent_comments;
  if (!persistent || !onToggle) return null;
  return (
    <div className="ib-prow">
      <span className="ib-txt">
        <span className="ib-l" id="ib-persistent-comments-label">
          Comments stay after Send
        </span>
        <span className="ib-desc">
          {persistent.env !== null
            ? `PLANNOTATOR_EXPERIMENTAL turns it ${persistent.env ? 'on' : 'off'}.`
            : 'Comments you sent stay on the file and the message, by round, and fold away once you resolve them. Each round sends the open ones again, and agents read them with their ids.'}
        </span>
      </span>
      <span className="ib-ctl">
        <Switch on={persistent.on} labelledBy="ib-persistent-comments-label" disabled={persistent.env !== null} onClick={() => onToggle(!persistent.on, 'persistent_comments')} />
      </span>
    </div>
  );
}
