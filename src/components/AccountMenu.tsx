// The account's menu, opened from its avatar.

import { LogOut, Settings, User } from 'lucide-react';

import * as actions from '../lib/actions';
import { useApp } from '../store/app';
import { useAuth } from '../store/auth';
import { Avatar } from './Avatar';
import { Menu } from './Menu';

export function AccountMenu() {
  const account = useAuth((s) => s.session?.account);
  const openPage = useApp((s) => s.openPage);
  if (!account) return null;

  return (
    <Menu
      label={`Account: ${account.name}`}
      triggerClassName="avatar-btn"
      header={
        <div className="menu-head">
          <Avatar account={account} size={30} />
          <div>
            <b>{account.name}</b>
            <span>{account.email}</span>
          </div>
        </div>
      }
      trigger={<Avatar account={account} />}
      items={[
        { label: 'Profile', icon: <User size={14} strokeWidth={1.5} />, onSelect: () => openPage('profile') },
        { label: 'Settings', icon: <Settings size={14} strokeWidth={1.5} />, shortcut: '⌘,', onSelect: () => openPage('general') },
        { label: 'Sign out', icon: <LogOut size={14} strokeWidth={1.5} />, separated: true, onSelect: () => void actions.signOut() },
      ]}
    />
  );
}
