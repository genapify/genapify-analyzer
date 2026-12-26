// The disc that stands for an account: its photo, or its initials on a colour.

import type { CSSProperties } from 'react';

import { initials } from '../lib/account';
import type { Account } from '../lib/types';

/** The colours an avatar can have. They are tokens, so each theme has its own. */
export const AVATAR_COLORS = ['var(--av-1)', 'var(--av-2)', 'var(--av-3)', 'var(--av-4)', 'var(--av-5)', 'var(--av-6)'];

type Face = Pick<Account, 'name' | 'color' | 'avatar'>;

export function Avatar({ account, size = 26 }: { account: Face; size?: number }) {
  const style = {
    '--av': AVATAR_COLORS[account.color % AVATAR_COLORS.length],
    width: size,
    height: size,
    fontSize: Math.round(size * 0.4),
  } as CSSProperties;
  return (
    <span className="avatar" style={style} aria-hidden="true">
      {account.avatar ? <img src={account.avatar} alt="" /> : initials(account.name)}
    </span>
  );
}
