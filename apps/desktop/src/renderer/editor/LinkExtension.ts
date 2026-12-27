import { Mark, mergeAttributes } from '@tiptap/core';
import { isHttpLinkUrl } from '@endpaper/core/links';

export const TEXT_LINK_MARK = 'link';

/**
 * Inline http/https link mark. Rendering an anchor with target and rel is
 * safe: clicks in the editor are intercepted and go through window.endpaper.
 * openLink, never through an in-window navigation.
 */
export const LinkExtension = Mark.create({
  name: TEXT_LINK_MARK,
  inclusive: false,

  addAttributes() {
    return {
      href: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('href'),
        renderHTML: (attributes: Record<string, unknown>) => ({ href: String(attributes.href ?? '') }),
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'a[href]',
        getAttrs: (element) => {
          const href = (element as HTMLElement).getAttribute('href');
          return isHttpLinkUrl(href) ? { href } : false;
        },
      },
    ];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'a',
      mergeAttributes(HTMLAttributes, {
        class: 'text-link',
        'data-link': '',
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
      }),
      0,
    ];
  },
});
