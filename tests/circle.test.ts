import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { bindContextRing, contextHealthTab, openContextHealthTab, requestContextHealthRefresh } from '../src/circle.ts';

const pane = (id: string) => `<div data-split-pane-id="${id}">
  <header><span hidden></span></header><main data-thread-window>
    <button aria-label="Context window 18% used"><i></i></button>
    <button aria-label="Stop run"></button>
  </main></div>`;

test('clicking the ring opens the tab in its own split pane and preserves other clicks', () => {
  const { window } = new JSDOM(pane('left') + pane('right'));
  const [left, right] = window.document.querySelectorAll('header span');
  const opened: string[] = [];
  bindContextRing(left as HTMLElement, () => { opened.push('left'); return true; });
  bindContextRing(right as HTMLElement, () => { opened.push('right'); return true; });
  const ring = window.document.querySelectorAll('button i')[1]!;

  const click = new window.MouseEvent('click', { bubbles: true, cancelable: true });
  ring.dispatchEvent(click);
  assert.equal(click.defaultPrevented, true);
  assert.deepEqual(opened, ['right']);
  window.document.querySelectorAll('button')[3]!.click();
  assert.deepEqual(opened, ['right']);
  window.close();
});

test('modifier clicks, middle-click and declined panel opens fall through to BB', () => {
  const { window } = new JSDOM(pane('main'));
  const marker = window.document.querySelector('header span') as HTMLElement;
  const ring = window.document.querySelector('button')!;
  let attempts = 0;
  const off = bindContextRing(marker, () => { attempts++; return false; });
  for (const modifier of ['shiftKey', 'ctrlKey', 'metaKey', 'altKey'] as const) {
    const event = new window.MouseEvent('click', { bubbles: true, cancelable: true, [modifier]: true });
    ring.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false);
  }
  const middle = new window.MouseEvent('click', { bubbles: true, cancelable: true, button: 1 });
  ring.dispatchEvent(middle);
  assert.equal(attempts, 0);

  const click = new window.MouseEvent('click', { bubbles: true, cancelable: true });
  ring.dispatchEvent(click);
  assert.equal(attempts, 1);
  assert.equal(click.defaultPrevented, false);
  off?.();
  window.close();
});

test('reopening the existing thread tab requests a refresh for that thread only', () => {
  const { window } = new JSDOM('<main></main>');
  const refreshes: unknown[] = [];
  window.document.addEventListener('context-health:refresh', event => {
    refreshes.push((event as CustomEvent).detail);
  });
  const existing = [{
    detail: { kind: 'plugin', tab: contextHealthTab },
  }];
  let opens = 0;
  const openTab = () => { opens++; return true; };

  assert.equal(openContextHealthTab([], openTab, window.document, 'thr_first'), true);
  assert.deepEqual(refreshes, []);
  assert.equal(openContextHealthTab(existing, openTab, window.document, 'thr_second'), true);
  assert.deepEqual(refreshes, [{ threadId: 'thr_second' }]);
  assert.equal(openContextHealthTab(existing, () => false, window.document, 'thr_declined'), false);
  assert.deepEqual(refreshes, [{ threadId: 'thr_second' }]);
  assert.equal(opens, 2);
  window.close();
});

test('refresh events are created in the owning document and carry the thread id', () => {
  const { window } = new JSDOM('<main></main>');
  let received: unknown;
  window.document.addEventListener('context-health:refresh', event => {
    received = (event as CustomEvent).detail;
  });
  requestContextHealthRefresh(window.document, 'thr_current');
  assert.deepEqual(received, { threadId: 'thr_current' });
  window.close();
});
