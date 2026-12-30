export const DEFAULT_DOCUMENT_TITLE = 'Outside.vip — Event Discovery & Tickets';

const SELF_MANAGED_TITLE_PREFIXES = ['/events/', '/terms/'];

export function isRouteWithSelfManagedTitle(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (normalized === '/events') {
    return false;
  }
  return SELF_MANAGED_TITLE_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export interface DocumentMetaTagEntry {
  attr: 'name' | 'property';
  key: string;
  content: string;
}

/**
 * Sets `document.title` and an optional list of `<meta>` tags, returning a cleanup
 * callback that restores `DEFAULT_DOCUMENT_TITLE` and reverts or removes any mutated
 * meta tags when the route unmounts or its entity changes.
 */
export function applyDocumentTitleAndMeta(
  title: string,
  metaTags: DocumentMetaTagEntry[] = [],
  fallbackTitle: string = DEFAULT_DOCUMENT_TITLE
): () => void {
  if (typeof document === 'undefined') {
    return () => {};
  }

  document.title = title;

  const updatedEntries: Array<{
    element: Element;
    previousContent: string | null;
    created: boolean;
  }> = [];

  for (const tag of metaTags) {
    if (typeof document.querySelector !== 'function' || !document.head?.appendChild) {
      continue;
    }

    let element = document.querySelector(`meta[${tag.attr}="${tag.key}"]`);
    const created = !element;
    const previousContent = element ? element.getAttribute('content') : null;

    if (!element) {
      element = document.createElement('meta');
      element.setAttribute(tag.attr, tag.key);
      document.head.appendChild(element);
    }

    element.setAttribute('content', tag.content);
    updatedEntries.push({ element, previousContent, created });
  }

  return () => {
    document.title = fallbackTitle;
    for (const entry of updatedEntries) {
      if (entry.created) {
        if (typeof (entry.element as any).remove === 'function') {
          (entry.element as any).remove();
        } else {
          entry.element.parentNode?.removeChild?.(entry.element);
        }
      } else if (entry.previousContent !== null) {
        entry.element.setAttribute('content', entry.previousContent);
      }
    }
  };
}
