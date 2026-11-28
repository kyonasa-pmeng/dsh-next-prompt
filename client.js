window.__ModuleLoader__.load({
  id: 'dsh-next-prompt',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useState } = React;

    const NS = 'next-prompt';

    const EN = {
      'dock.label': 'Predicted next message',
      'dock.insert': 'Fill the predicted message',
      'dock.dismiss': 'Dismiss prediction',
    };

    const ZH = {
      'dock.label': '预测的下一句',
      'dock.insert': '填入预测内容',
      'dock.dismiss': '关闭预测',
    };

    const CSS = `
      .np-dock {
        display: flex;
        align-items: center;
        gap: 8px;
        margin: 6px 2px 0;
        padding: 5px 8px 5px 10px;
        min-height: 28px;
        border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 10px;
        background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-secondary);
        font-size: 12px;
        line-height: 1.4;
      }
      .np-spark {
        display: inline-flex;
        flex: none;
        color: var(--dsw-alias-brand-primary);
      }
      .np-key {
        flex: none;
        padding: 3px 5px;
        border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 5px;
        background: var(--dsw-alias-bg-layer-2);
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 10px;
        line-height: 1;
      }
      .np-text {
        flex: 1 1 auto;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        cursor: pointer;
      }
      .np-text:hover {
        color: var(--dsw-alias-label-primary);
      }
      .np-close {
        flex: none;
        padding: 2px 4px;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        font: inherit;
        font-size: 14px;
        line-height: 1;
        cursor: pointer;
      }
      .np-close:hover {
        background: var(--dsw-alias-bg-layer-2);
        color: var(--dsw-alias-label-primary);
      }
    `;

    function SparkIcon() {
      return h(
        'svg',
        {
          width: 14,
          height: 14,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': true,
        },
        h('path', {
          d: 'M8 1.5l1.15 3.2a3.2 3.2 0 0 0 2.15 2.15L14.5 8l-3.2 1.15a3.2 3.2 0 0 0-2.15 2.15L8 14.5l-1.15-3.2a3.2 3.2 0 0 0-2.15-2.15L1.5 8l3.2-1.15A3.2 3.2 0 0 0 6.85 4.7L8 1.5z',
          fill: 'currentColor',
        }),
      );
    }

    function SuggestionDock(props) {
      const { sessionId, inputActions, useInput, useSessionStatus, t } = props;
      const draft = useInput((state) => state?.draft) ?? '';
      const phase = useInput((state) => state?.phase) ?? 'plain';
      const running = useSessionStatus((snapshot) => snapshot?.get?.(sessionId)?.running === true);
      const [suggestion, setSuggestion] = useState(null);

      useEffect(() => {
        if (typeof EventSource === 'undefined') return undefined;
        let alive = true;
        const source = new EventSource(
          `/plugins/next-prompt/events?session=${encodeURIComponent(sessionId)}`,
        );
        source.onmessage = (event) => {
          if (!alive) return;
          try {
            const frame = JSON.parse(event.data);
            if (frame === null || typeof frame !== 'object' || frame.sessionId !== sessionId) return;
            if (typeof frame.text === 'string' && frame.text !== '') {
              setSuggestion({ text: frame.text, at: frame.at });
            } else {
              setSuggestion(null);
            }
          } catch {
            // Ignore malformed frames; the next state frame replaces the view.
          }
        };
        source.onerror = () => {
          if (alive) setSuggestion(null);
        };
        return () => {
          alive = false;
          source.close();
        };
      }, [sessionId]);

      const dismiss = useCallback(() => {
        setSuggestion(null);
        fetch(`/plugins/next-prompt/dismiss?session=${encodeURIComponent(sessionId)}`, {
          method: 'POST',
        }).catch(() => {});
      }, [sessionId]);

      const accept = useCallback(() => {
        if (suggestion === null) return;
        const text = suggestion.text;
        let inserted = inputActions.insertText(text, inputActions.captureInsertion());
        if (!inserted) {
          // One fresh capture covers an edit that landed between render and
          // key press; never fall back to replacing the draft wholesale.
          inserted = inputActions.insertText(text, inputActions.captureInsertion());
        }
        if (inserted) dismiss();
      }, [suggestion, inputActions, dismiss]);

      useEffect(() => {
        if (suggestion === null || running || phase !== 'plain' || draft !== '') return undefined;
        const onKeyDown = (event) => {
          if (event.defaultPrevented || event.isComposing) return;
          if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
          const target = event.target;
          if (!(target instanceof HTMLElement) || target.isContentEditable !== true) return;
          event.preventDefault();
          event.stopPropagation();
          accept();
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
      }, [suggestion, running, phase, draft, accept]);

      if (suggestion === null || running || phase !== 'plain' || draft !== '') return null;

      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h(
          'div',
          { className: 'np-dock', role: 'group', 'aria-label': t('dock.label') },
          h('span', { className: 'np-spark' }, h(SparkIcon, null)),
          h('kbd', { className: 'np-key' }, 'Tab'),
          h(
            'span',
            {
              className: 'np-text',
              title: suggestion.text,
              role: 'button',
              tabIndex: 0,
              'aria-label': t('dock.insert'),
              onClick: accept,
              onKeyDown: (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  accept();
                }
              },
            },
            suggestion.text,
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'np-close',
              'aria-label': t('dock.dismiss'),
              title: t('dock.dismiss'),
              onClick: (event) => {
                event.stopPropagation();
                dismiss();
              },
            },
            '×',
          ),
        ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const disposeEn = ctx.locale.register(NS, 'en', EN);
          const disposeZh = ctx.locale.register(NS, 'zh', ZH);
          return () => {
            disposeEn();
            disposeZh();
          };
        });

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'next-prompt',
              order: 2,
              locale: NS,
              label: () => 'Next prompt',
            },
            SuggestionDock,
          ),
        );
      },
    };
  },
});
