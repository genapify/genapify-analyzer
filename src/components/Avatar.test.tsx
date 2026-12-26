// The disc that stands for an account.

import { describe, expect, it } from 'vitest';

import { mount } from '../test/page';
import { Avatar, AVATAR_COLORS } from './Avatar';

const face = (over: Partial<{ name: string; color: number; avatar: string | null }> = {}) => ({ name: 'Ada Lovelace', color: 0, avatar: null, ...over });

describe('an avatar', () => {
  it('shows the initials on the colour chosen, when there is no photo', async () => {
    const page = mount();
    await page.draw(<Avatar account={face({ color: 2 })} />);
    const avatar = page.find('.avatar');
    expect(avatar.textContent).toBe('AL');
    expect(avatar.style.getPropertyValue('--av')).toBe(AVATAR_COLORS[2]);
    expect(avatar.getAttribute('aria-hidden')).toBe('true');
    expect(page.all('img')).toHaveLength(0);
  });

  it('shows the photo when there is one, and no initials', async () => {
    const page = mount();
    await page.draw(<Avatar account={face({ avatar: 'data:image/png;base64,AAAA' })} />);
    expect(page.find<HTMLImageElement>('img').getAttribute('src')).toBe('data:image/png;base64,AAAA');
    expect(page.find<HTMLImageElement>('img').alt).toBe('');
    expect(page.find('.avatar').textContent).toBe('');
  });

  it('is as large as asked, with letters to match', async () => {
    const page = mount();
    await page.draw(<Avatar account={face()} size={72} />);
    const avatar = page.find('.avatar');
    expect(avatar.style.width).toBe('72px');
    expect(avatar.style.height).toBe('72px');
    expect(avatar.style.fontSize).toBe('29px');
  });

  it('falls back to a colour it has for a number it does not know', async () => {
    const page = mount();
    await page.draw(<Avatar account={face({ color: 9 })} />);
    expect(page.find('.avatar').style.getPropertyValue('--av')).toBe(AVATAR_COLORS[9 % AVATAR_COLORS.length]);
  });
});
