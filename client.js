window.__ModuleLoader__.load({
  id: 'dsh-next-prompt',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useLayoutEffect, useRef, useState } = React;

    const CSS = `
      .np-ghost {
        position: absolute;
        z-index: 1;
        color: var(--dsw-alias-label-caption);
        font: inherit;
        line-height: inherit;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        pointer-events: none;
        user-select: none;
      }
      [data-composer-card]:has([data-np-ghost]) [data-composer-placeholder] {
        visibility: hidden;
      }
    `;

    /** The model must never surface tool envelopes or its own prompt as a hint. */
    function looksLikeLeak(text) {
      return /DSML|[｜|]{2}\s*(?:calls|invoke)\b|invoke\s+name\s*=\s*["']|\[Automatic next-message prediction|The next turn belongs to the USER|No tools are available for this call/i.test(
        text,
      );
    }

    function SuggestionGhost(props) {
      const { sessionId, inputActions, useInput, useSessionStatus } = props;
      const draft = useInput((state) => state?.draft) ?? '';
      const phase = useInput((state) => state?.phase) ?? 'plain';
      const running = useSessionStatus((snapshot) => snapshot?.get?.(sessionId)?.running === true);
      const [suggestion, setSuggestion] = useState(null);
      const ghostRef = useRef(null);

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
            if (
              typeof frame.text === 'string'
              && frame.text !== ''
              && !looksLikeLeak(frame.text)
            ) {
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
        if (suggestion === null || inputActions === undefined) return;
        const text = suggestion.text;
        let inserted = inputActions.insertText(text, inputActions.captureInsertion());
        if (!inserted) {
          // One fresh capture covers an edit that landed between render and
          // key press; never replace the whole draft.
          inserted = inputActions.insertText(text, inputActions.captureInsertion());
        }
        if (inserted) dismiss();
      }, [suggestion, inputActions, dismiss]);

      const ghostVisible = suggestion !== null && !running && phase === 'plain' && draft === '';

      // Align the ghost with the host's own placeholder, then follow the card's
      // size so a sidebar resize cannot leave it floating in the wrong place.
      useLayoutEffect(() => {
        if (!ghostVisible) return undefined;
        const ghost = ghostRef.current;
        const card = ghost?.closest('[data-composer-card]');
        const placeholder = card?.querySelector('[data-composer-placeholder]');
        if (!ghost || !card || !placeholder) return undefined;
        const align = () => {
          const cardRect = card.getBoundingClientRect();
          const placeholderRect = placeholder.getBoundingClientRect();
          ghost.style.top = `${placeholderRect.top - cardRect.top}px`;
          ghost.style.left = `${placeholderRect.left - cardRect.left}px`;
          ghost.style.right = `${cardRect.right - placeholderRect.right + 8}px`;
        };
        align();
        if (typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(align);
        observer.observe(card);
        return () => observer.disconnect();
      }, [ghostVisible, suggestion]);

      useEffect(() => {
        if (!ghostVisible) return undefined;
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
      }, [ghostVisible, accept]);

      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        ghostVisible
          ? h(
              'div',
              {
                ref: ghostRef,
                'data-np-ghost': '',
                className: 'np-ghost',
                'aria-hidden': true,
              },
              suggestion.text,
            )
          : null,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.overlay', () =>
          ctx.slots.register(
            {
              name: 'conversation.input.overlay',
              id: 'next-prompt',
              order: 5,
              label: () => 'Next prompt',
            },
            SuggestionGhost,
          ),
        );
      },
    };
  },
});
