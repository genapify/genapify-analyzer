// The pieces every form is made of: what they label, what they say, and what they hand back.

import { describe, expect, it, vi } from 'vitest';

import { mount } from '../test/page';
import { FieldGroup, FormError, Group, PasswordField, Row, Segmented, Strength, Switch, TextAreaField, TextField } from './forms';

describe('a text field', () => {
  it('ties its label to the input, and its hint and its error to it as well', async () => {
    const page = mount();
    await page.draw(<TextField label="Email" value="" onChange={() => undefined} hint="You sign in with this." error="Enter an email address." />);
    const input = page.find<HTMLInputElement>('input');
    expect(page.find<HTMLLabelElement>('label').htmlFor).toBe(input.id);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const described = (input.getAttribute('aria-describedby') ?? '').split(' ');
    expect(described.map((id) => document.getElementById(id)?.textContent)).toEqual(['You sign in with this.', 'Enter an email address.']);
  });

  it('is not marked wrong, and describes nothing, when it has no error and no hint', async () => {
    const page = mount();
    await page.draw(<TextField label="Email" value="" onChange={() => undefined} />);
    const input = page.find<HTMLInputElement>('input');
    expect(input.hasAttribute('aria-invalid')).toBe(false);
    expect(input.hasAttribute('aria-describedby')).toBe(false);
  });

  it('hands back what was typed', async () => {
    const onChange = vi.fn();
    const page = mount();
    await page.draw(<TextField label="Email" type="email" value="" onChange={onChange} autoComplete="username" />);
    await page.type('input', 'ada@example.com');
    expect(onChange).toHaveBeenCalledWith('ada@example.com');
    expect(page.find<HTMLInputElement>('input').type).toBe('email');
    expect(page.find<HTMLInputElement>('input').autocomplete).toBe('username');
  });
});

describe('a text area', () => {
  it('is a textarea of the rows asked for, and hands back what was typed', async () => {
    const onChange = vi.fn();
    const page = mount();
    await page.draw(<TextAreaField label="About" value="" onChange={onChange} rows={4} hint="0 of 240 characters." />);
    const area = page.find<HTMLTextAreaElement>('textarea');
    expect(area.rows).toBe(4);
    expect(page.find<HTMLLabelElement>('label').htmlFor).toBe(area.id);
    await page.type('textarea', 'Looks at sales.');
    expect(onChange).toHaveBeenCalledWith('Looks at sales.');
  });
});

describe('a password field', () => {
  it('hides the password until the eye is used, and says which way round it is', async () => {
    const page = mount();
    await page.draw(<PasswordField label="Password" value="secret" onChange={() => undefined} autoComplete="current-password" />);
    expect(page.find<HTMLInputElement>('input').type).toBe('password');
    expect(page.find('.pw-toggle').getAttribute('aria-label')).toBe('Show password');
    expect(page.find('.pw-toggle').getAttribute('aria-pressed')).toBe('false');
    await page.click('.pw-toggle');
    expect(page.find<HTMLInputElement>('input').type).toBe('text');
    expect(page.find('.pw-toggle').getAttribute('aria-label')).toBe('Hide password');
    expect(page.find('.pw-toggle').getAttribute('aria-pressed')).toBe('true');
    await page.click('.pw-toggle');
    expect(page.find<HTMLInputElement>('input').type).toBe('password');
  });

  it('shows what is put under it, and ties its error to the input', async () => {
    const page = mount();
    await page.draw(
      <PasswordField label="New password" value="" onChange={() => undefined} autoComplete="new-password" hint="At least 8 characters." error="Use at least 8 characters.">
        <span className="meter">Good</span>
      </PasswordField>,
    );
    expect(page.texts('.meter')).toEqual(['Good']);
    const input = page.find<HTMLInputElement>('input');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const described = (input.getAttribute('aria-describedby') ?? '').split(' ');
    expect(described.map((id) => document.getElementById(id)?.textContent)).toEqual(['At least 8 characters.', 'Use at least 8 characters.']);
  });
});

describe('the strength meter', () => {
  it('says nothing about an empty password, and marks how strong one is', async () => {
    const page = mount();
    await page.draw(<Strength value="" />);
    expect(page.container.innerHTML).toBe('');
    await page.draw(<Strength value="short" />);
    expect(page.texts('.strength span')).toEqual(['Too short']);
    expect(page.all('.strength-bars i.on')).toHaveLength(0);
    await page.draw(<Strength value="eightchr" />);
    expect(page.texts('.strength span')).toEqual(['Weak']);
    expect(page.all('.strength-bars i.on')).toHaveLength(1);
    await page.draw(<Strength value="Fourteenchars1" />);
    expect(page.texts('.strength span')).toEqual(['Strong']);
    expect(page.all('.strength-bars i.on')).toHaveLength(4);
    expect(page.find('.strength').getAttribute('aria-hidden')).toBe('true');
  });
});

describe('a switch', () => {
  it('says whether it is on, and hands back the other state', async () => {
    const onChange = vi.fn();
    const page = mount();
    await page.draw(<Switch label="Line numbers" checked={false} onChange={onChange} />);
    expect(page.find('[role="switch"]').getAttribute('aria-checked')).toBe('false');
    expect(page.find('[role="switch"]').getAttribute('aria-label')).toBe('Line numbers');
    await page.click('[role="switch"]');
    expect(onChange).toHaveBeenCalledWith(true);
    await page.draw(<Switch label="Line numbers" checked onChange={onChange} />);
    expect(page.find('[role="switch"]').getAttribute('aria-checked')).toBe('true');
    await page.click('[role="switch"]');
    expect(onChange).toHaveBeenLastCalledWith(false);
  });
});

describe('a segmented control', () => {
  it('is a named group of choices, with the chosen one pressed', async () => {
    const onChange = vi.fn();
    const page = mount();
    await page.draw(<Segmented label="Code size" value={12} options={[[12, '12'], [13, '13'], [14, '14']]} onChange={onChange} />);
    expect(page.find('[role="group"]').getAttribute('aria-label')).toBe('Code size');
    expect(page.texts('[aria-pressed="true"]')).toEqual(['12']);
    expect(page.texts('.seg button.on')).toEqual(['12']);
    await page.press('14');
    expect(onChange).toHaveBeenCalledWith(14);
  });
});

describe('a group of settings', () => {
  it('has a heading, which can be the page\'s own, and a hint under it', async () => {
    const page = mount();
    await page.draw(
      <Group title="General" hint="How Analyzer looks and reads.">
        <span>rows</span>
      </Group>,
    );
    expect(page.find('section h2').textContent).toBe('General');
    expect(page.texts('.sgroup-hint')).toEqual(['How Analyzer looks and reads.']);
    expect(page.texts('section span')).toEqual(['rows']);
    await page.draw(
      <Group title="General" heading="h1">
        <p>rows</p>
      </Group>,
    );
    expect(page.find('section h1').textContent).toBe('General');
    expect(page.all('h2')).toHaveLength(0);
  });
});

describe('a row', () => {
  it('labels its control when it has one, and says what it does', async () => {
    const page = mount();
    await page.draw(
      <Row label="Version" hint="The version of the app." htmlFor="version">
        <input id="version" />
      </Row>,
    );
    expect(page.find<HTMLLabelElement>('.srow-label label').htmlFor).toBe('version');
    expect(page.texts('.srow-label small')).toEqual(['The version of the app.']);
    expect(page.find('.srow').className).not.toContain('wide');
  });

  it('names a set of controls with a span, and can take the whole width', async () => {
    const page = mount();
    await page.draw(
      <Row label="Permission" wide>
        <button type="button">Ask</button>
      </Row>,
    );
    expect(page.texts('.srow-label span')).toEqual(['Permission']);
    expect(page.all('label')).toHaveLength(0);
    expect(page.find('.srow').className).toContain('wide');
  });
});

describe('a group of controls in a form', () => {
  it('is named by a span rather than a label, and has its hint', async () => {
    const page = mount();
    await page.draw(
      <FieldGroup label="Colour" hint="Behind your initials.">
        <button type="button">Green</button>
      </FieldGroup>,
    );
    expect(page.texts('.f-label')).toEqual(['Colour']);
    expect(page.all('label')).toHaveLength(0);
    expect(page.texts('.f-hint')).toEqual(['Behind your initials.']);
  });
});

describe('a form error', () => {
  it('is announced at once', async () => {
    const page = mount();
    await page.draw(<FormError>That email and password do not match an account on this Mac.</FormError>);
    expect(page.find('[role="alert"]').textContent).toBe('That email and password do not match an account on this Mac.');
  });
});
