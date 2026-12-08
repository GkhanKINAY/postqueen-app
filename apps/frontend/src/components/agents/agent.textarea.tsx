import React, { useRef, useEffect, forwardRef, useImperativeHandle } from "react";
import { COPILOT_MESSAGE_MAX_CHARS } from "@gitroom/helpers/utils/copilot.context";
import { useToaster } from "@gitroom/react/toaster/toaster";
import { useT } from "@gitroom/react/translation/get.transation.service.client";

interface AutoResizingTextareaProps {
  maxRows?: number;
  placeholder?: string;
  value: string;
  onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  autoFocus?: boolean;
}

/**
 * Grows with its content up to `maxRows`, then scrolls. The limit is derived
 * from the computed line height on every change rather than from a
 * `scrollHeight` snapshot taken on mount: that snapshot was 0 whenever the
 * chat mounted before layout, which pinned `max-height: 0` and left the box
 * at its CSS `min-height` with the first line scrolled out of view.
 */
const AutoResizingTextarea = forwardRef<HTMLTextAreaElement, AutoResizingTextareaProps>(
  (
    {
      maxRows = 1,
      placeholder,
      value,
      onChange,
      onKeyDown,
      onCompositionStart,
      onCompositionEnd,
      autoFocus,
    },
    ref,
  ) => {
    const internalTextareaRef = useRef<HTMLTextAreaElement>(null);
    const toaster = useToaster();
    const t = useT();

    useImperativeHandle(ref, () => internalTextareaRef.current as HTMLTextAreaElement);

    useEffect(() => {
      if (autoFocus) {
        internalTextareaRef.current?.focus();
      }
    }, [autoFocus]);

    useEffect(() => {
      const textarea = internalTextareaRef.current;
      if (!textarea) {
        return;
      }
      const style = getComputedStyle(textarea);
      const lineHeight =
        parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5 || 20;
      const limit =
        lineHeight * maxRows +
        (parseFloat(style.paddingTop) || 0) +
        (parseFloat(style.paddingBottom) || 0);
      textarea.style.maxHeight = `${limit}px`;
      if (!value) {
        // Empty: the stylesheet's min-height is the whole answer. Measuring
        // here ran before the chat had its final layout on some widths and
        // pinned the box at the limit until the first keystroke.
        textarea.style.height = "";
        return;
      }
      textarea.style.height = "auto";
      textarea.style.height = `${Math.min(textarea.scrollHeight, limit)}px`;
    }, [value, maxRows]);

    return (
      <textarea
        ref={internalTextareaRef}
        value={value}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        placeholder={placeholder}
        // The server refuses a longer message (`assertRun`), and CopilotKit
        // shows that refusal nowhere: the cap is here, where it is seen. A
        // paste the cap cuts says so instead of losing its end quietly.
        maxLength={COPILOT_MESSAGE_MAX_CHARS}
        onPaste={(event) => {
          const field = event.currentTarget;
          const kept =
            field.value.length - (field.selectionEnd - field.selectionStart);
          if (
            kept + event.clipboardData.getData("text").length >
            COPILOT_MESSAGE_MAX_CHARS
          ) {
            toaster.show(
              // Single quotes: the i18n check reads only single-quoted keys.
              t(
                'copilot_message_paste_cut',
                'AI Copilot messages can be up to 20,000 characters, so the pasted text was cut.'
              ),
              "warning"
            );
          }
        }}
        style={{
          overflow: "auto",
          resize: "none",
        }}
        rows={1}
      />
    );
  },
);

export default AutoResizingTextarea;
