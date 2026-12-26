// The kernel that runs Python cells.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import { mount } from '../test/page';
import { useApp } from '../store/app';
import type { NotebookView, PythonInfo } from '../lib/types';
import { SettingsPython } from './SettingsPython';
import { Toasts } from './Toasts';

vi.mock('../lib/ipc', () => ({ api: { restartKernel: vi.fn(), setupPython: vi.fn(), info: vi.fn() } }));

const available: PythonInfo = { available: true, version: '3.12.7', path: '/opt/analyzer/sidecar/.venv/bin/python', error: null };
const missing: PythonInfo = { available: false, version: null, path: null, error: 'Python runtime not found. Set ANALYZER_PYTHON, or create sidecar/.venv.' };

const draw = (page: ReturnType<typeof mount>) => page.draw(<><SettingsPython /><Toasts /></>);

beforeEach(() => {
  vi.mocked(api.restartKernel).mockResolvedValue(undefined);
  vi.mocked(api.setupPython).mockResolvedValue(undefined);
  vi.mocked(api.info).mockResolvedValue({ python: available } as Awaited<ReturnType<typeof api.info>>);
  useApp.setState({ python: available, setup: null, nb: null, toasts: [] });
});

describe('the Python settings', () => {
  it('say that the kernel is running, and where its interpreter is', async () => {
    const page = mount();
    await draw(page);
    expect(page.find('h1').textContent).toBe('Python');
    expect(page.texts('.srow-value')).toEqual(['Python 3.12.7', '/opt/analyzer/sidecar/.venv/bin/python']);
    expect(page.find('.dot').className).not.toContain('off');
    expect(page.find('.srow-value.path').getAttribute('title')).toBe('/opt/analyzer/sidecar/.venv/bin/python');
    expect(page.texts('.srow .btn')).toEqual(['Restart kernel']);
  });

  it('restart the kernel', async () => {
    const page = mount();
    await draw(page);
    await page.press('Restart kernel');
    expect(api.restartKernel).toHaveBeenCalledTimes(1);
    expect(page.screen.texts('.toast')).toEqual(['Python kernel restarted']);
  });

  it('do not restart it while a run is on', async () => {
    useApp.setState({ nb: { running: true } as NotebookView });
    const page = mount();
    await draw(page);
    expect(page.find<HTMLButtonElement>('.srow .btn').disabled).toBe(true);
  });

  it('say when Python is missing, and offer to set it up', async () => {
    useApp.setState({ python: missing });
    const page = mount();
    await draw(page);
    expect(page.texts('.srow-value')).toEqual(['Python is not available', 'Python runtime not found. Set ANALYZER_PYTHON, or create sidecar/.venv.']);
    expect(page.find('.dot').className).toContain('off');
    expect(page.find('.srow-value.error-text')).not.toBeNull();
    await page.press('Set up Python');
    expect(api.setupPython).toHaveBeenCalledTimes(1);
    expect(api.restartKernel).toHaveBeenCalledTimes(1);
    expect(useApp.getState().python).toEqual(available);
    expect(page.screen.texts('.toast')).toEqual(['Python is set up', 'Python kernel restarted']);
  });

  it('show what the setup is doing, and wait for it', async () => {
    useApp.setState({ python: missing, setup: { running: true, line: 'Collecting polars', error: null } });
    const page = mount();
    await draw(page);
    expect(page.texts('.srow-value')).toEqual(['Setting up Python', 'Collecting polars']);
    expect(page.all('.srow-value.error-text')).toHaveLength(0);
    expect(page.find<HTMLButtonElement>('.srow .btn.primary').disabled).toBe(true);
  });

  it('say when the setup failed', async () => {
    useApp.setState({ python: missing, setup: { running: false, line: '', error: 'uv is not installed' } });
    const page = mount();
    await draw(page);
    expect(page.texts('.srow-value')).toEqual(['Python is not available', 'uv is not installed']);
    expect(page.find<HTMLButtonElement>('.srow .btn.primary').disabled).toBe(false);
  });
});
