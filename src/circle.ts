export const contextHealthTab = {
  id: 'context-health',
  context: { kind: 'thread' },
  availability: 'action',
} as const;

const paneSelector = '[data-split-pane-id]';
const threadSelector = '[data-thread-window]';
const ringSelector = 'button[aria-label^="Context window "]';
type PanelTab = {
  detail: {
    kind: string;
    tab?: { id: string; context?: { kind: string } };
  };
};

export function requestContextHealthRefresh(document: Document, threadId: string) {
  const view = document.defaultView;
  if (!view) return;
  document.dispatchEvent(new view.CustomEvent('context-health:refresh', { detail: { threadId } }));
}

export function openContextHealthTab(
  tabs: readonly PanelTab[],
  openTab: () => boolean,
  document: Document,
  threadId: string,
) {
  const alreadyOpen = tabs.some(tab => tab.detail.kind === 'plugin'
    && tab.detail.tab?.id === contextHealthTab.id
    && tab.detail.tab.context?.kind === 'thread');
  const opened = openTab();
  if (opened && alreadyOpen) requestContextHealthRefresh(document, threadId);
  return opened;
}

export function bindContextRing(marker: HTMLElement, openTab: () => boolean) {
  const pane = marker.closest(paneSelector) ?? marker.closest(threadSelector);
  const view = marker.ownerDocument.defaultView;
  if (!pane || !view) return;

  const onClick = (event: Event) => {
    if (!(event instanceof view.MouseEvent) || event.button !== 0
      || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    if (!(event.target instanceof view.Element)) return;
    const ring = event.target.closest(ringSelector);
    const thread = ring?.closest(threadSelector);
    if (!thread || (thread.closest(paneSelector) ?? thread) !== pane) return;
    if (openTab()) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  pane.addEventListener('click', onClick, true);
  return () => pane.removeEventListener('click', onClick, true);
}
