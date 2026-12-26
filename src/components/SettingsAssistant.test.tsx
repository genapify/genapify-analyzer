// The assistant's settings, as the page holds them.

import { describe, expect, it, vi } from 'vitest';

import { mount } from '../test/page';
import { SettingsAssistant } from './SettingsAssistant';

// The assistant's own form is tested with the assistant; here it is only that the page holds it.
vi.mock('./AgentSettings', () => ({ AssistantSettings: () => <p data-testid="assistant-settings">Model, Thinking, Permission, API key</p> }));

describe('the assistant section', () => {
  it('is the assistant\'s own settings under the page\'s heading', async () => {
    const page = mount();
    await page.draw(<SettingsAssistant />);
    expect(page.find('h1').textContent).toBe('Assistant');
    expect(page.texts('.sgroup-hint')).toEqual(['The model it talks to, and what it may do. The assistant runs in its own process; if it stops, the notebook keeps working.']);
    expect(page.find('[data-testid="assistant-settings"]').closest('.pform.assistant')).not.toBeNull();
  });
});
