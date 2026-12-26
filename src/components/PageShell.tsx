// The frame the profile and the settings share: a top bar to get back from, and the list of pages.

import { useEffect, useRef } from 'react';
import { ArrowLeft, Search } from 'lucide-react';

import { SECTIONS, type PageId } from '../lib/pages';
import { useApp } from '../store/app';
import { useAuth } from '../store/auth';
import { AccountMenu } from './AccountMenu';
import { Avatar } from './Avatar';
import { ProfilePage } from './ProfilePage';
import { SettingsPage } from './SettingsPage';
import { ThemeButton } from './ui';

export function PageShell({ page }: { page: PageId }) {
  const account = useAuth((s) => s.session?.account);
  const openPage = useApp((s) => s.openPage);
  const closePage = useApp((s) => s.closePage);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  const main = useRef<HTMLElement>(null);

  // Each page starts at its top, with the reader's attention on it rather than where they were before.
  useEffect(() => {
    main.current?.scrollTo(0, 0);
    main.current?.focus({ preventScroll: true });
  }, [page]);

  if (!account) return null;

  return (
    <>
      <header className="topbar" data-tauri-drag-region="deep">
        <button className="btn" type="button" onClick={closePage} title="Back to the notebook">
          <ArrowLeft size={14} strokeWidth={1.5} />
          Notebook
        </button>
        <div className="crumb">
          <b>{page === 'profile' ? 'Profile' : 'Settings'}</b>
        </div>
        <div className="actions">
          <button className="btn icon" type="button" onClick={() => setPaletteOpen(true)} aria-label="Commands" title="Commands (Cmd+K)">
            <Search size={14} strokeWidth={1.5} />
          </button>
          <ThemeButton />
          <span className="rule" />
          <AccountMenu />
        </div>
      </header>
      <div className="page">
        <nav className="page-nav" aria-label="Account and settings">
          <button type="button" className="nav-account" aria-current={page === 'profile' ? 'page' : undefined} onClick={() => openPage('profile')}>
            <Avatar account={account} size={34} />
            <span>
              <b>{account.name}</b>
              <small>{account.email}</small>
            </span>
          </button>
          <div className="nav-group">Settings</div>
          {SECTIONS.map(({ id, title, icon: Icon }) => (
            <button key={id} type="button" className="nav-item" aria-current={page === id ? 'page' : undefined} onClick={() => openPage(id)}>
              <Icon size={15} strokeWidth={1.5} />
              {title}
            </button>
          ))}
        </nav>
        <main className="page-main" ref={main} tabIndex={-1}>
          <div className="page-content">{page === 'profile' ? <ProfilePage /> : <SettingsPage section={page} />}</div>
        </main>
      </div>
    </>
  );
}
