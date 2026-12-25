import { useCallback, useEffect, useRef, type RefObject } from 'react';

export interface VoiceTextareaProps {
  /** External programmatic value (e.g. '' on clear or preset text). Never clobbers active IME composition. */
  value: string;
  onValueChange: (next: string) => void;
  onSubmitText: (text: string) => void;
  autoSubmitEnabled?: boolean;
  autoSubmitDelayMs?: number;
  minAutoSubmitLength?: number;
  autoSubmitPattern?: RegExp;
  onAutoCountdownChange?: (counting: boolean) => void;
  cancelSignal?: number;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  placeholder?: string;
  ariaLabel?: string;
  maxLength?: number;
  rows?: number;
  maxHeightPx?: number;
  disabled?: boolean;
  className?: string;
}

/**
 * Uncontrolled-while-typing auto-growing textarea engineered for Chinese Pinyin IME & Android streaming voice keyboards.
 * - Never overwrites `el.value` during user typing or active IME composition.
 * - Avoids synchronous height reflow during active composition so OEM Android IMEs never drop composing buffers.
 * - Still syncs `onValueChange` even if an Android IME omits `compositionend`, so submit buttons stay enabled.
 */
export function VoiceTextarea({
  value,
  onValueChange,
  onSubmitText,
  autoSubmitEnabled = false,
  autoSubmitDelayMs = 1800,
  minAutoSubmitLength = 4,
  autoSubmitPattern,
  onAutoCountdownChange,
  cancelSignal = 0,
  inputRef,
  placeholder,
  ariaLabel,
  maxLength = 500,
  rows = 1,
  maxHeightPx = 112,
  disabled = false,
  className = '',
}: VoiceTextareaProps) {
  const localRef = useRef<HTMLTextAreaElement | null>(null);
  const elRef = inputRef ?? localRef;
  const isComposingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAutoSubmittedRef = useRef<string>('');
  const lastExternalValueRef = useRef<string>(value);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
      onAutoCountdownChange?.(false);
    }
  }, [onAutoCountdownChange]);

  const resize = useCallback(() => {
    const el = elRef.current;
    if (!el || isComposingRef.current) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, maxHeightPx)}px`;
  }, [elRef, maxHeightPx]);

  const scheduleAutoSubmit = useCallback(
    (rawText: string) => {
      clearTimer();
      if (!autoSubmitEnabled || disabled || isComposingRef.current) return;
      const trimmed = rawText.trim();
      if (trimmed.length < minAutoSubmitLength) return;
      if (autoSubmitPattern && !autoSubmitPattern.test(trimmed)) return;
      if (trimmed === lastAutoSubmittedRef.current) return;

      onAutoCountdownChange?.(true);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        onAutoCountdownChange?.(false);
        const latest = (elRef.current?.value ?? '').trim();
        if (
          !isComposingRef.current &&
          latest.length >= minAutoSubmitLength &&
          (!autoSubmitPattern || autoSubmitPattern.test(latest)) &&
          latest !== lastAutoSubmittedRef.current
        ) {
          lastAutoSubmittedRef.current = latest;
          onSubmitText(latest);
        }
      }, autoSubmitDelayMs);
    },
    [
      autoSubmitDelayMs,
      autoSubmitEnabled,
      autoSubmitPattern,
      clearTimer,
      disabled,
      elRef,
      minAutoSubmitLength,
      onAutoCountdownChange,
      onSubmitText,
    ],
  );

  // Sync external programmatic updates (e.g., reset to '' after submit, or preset button fill)
  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    if (value !== lastExternalValueRef.current) {
      lastExternalValueRef.current = value;
      if (!isComposingRef.current && el.value !== value) {
        el.value = value;
        resize();
      }
      if (value === '') {
        lastAutoSubmittedRef.current = '';
        clearTimer();
      }
    }
  }, [clearTimer, elRef, resize, value]);

  useEffect(() => {
    if (disabled || !autoSubmitEnabled) {
      clearTimer();
    }
  }, [autoSubmitEnabled, clearTimer, disabled]);

  useEffect(() => {
    if (cancelSignal > 0) {
      clearTimer();
      lastAutoSubmittedRef.current = (elRef.current?.value ?? '').trim();
    }
  }, [cancelSignal, clearTimer, elRef]);

  useEffect(() => () => clearTimer(), [clearTimer]);

  return (
    <textarea
      ref={elRef}
      defaultValue={value}
      rows={rows}
      maxLength={maxLength}
      disabled={disabled}
      placeholder={placeholder}
      aria-label={ariaLabel}
      onCompositionStart={() => {
        isComposingRef.current = true;
        clearTimer();
      }}
      onCompositionEnd={(e) => {
        isComposingRef.current = false;
        const next = e.currentTarget.value;
        lastExternalValueRef.current = next;
        onValueChange(next);
        resize();
        scheduleAutoSubmit(next);
      }}
      onChange={(e) => {
        const next = e.currentTarget.value;
        const nativeComposing =
          'isComposing' in e.nativeEvent && Boolean((e.nativeEvent as InputEvent).isComposing);
        lastExternalValueRef.current = next;
        onValueChange(next);
        if (isComposingRef.current || nativeComposing) {
          // Never force layout reflow or trigger auto-submit while IME is composing
          clearTimer();
          return;
        }
        resize();
        scheduleAutoSubmit(next);
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || isComposingRef.current || e.keyCode === 229) {
          return;
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          clearTimer();
          const current = e.currentTarget.value;
          lastAutoSubmittedRef.current = current.trim();
          onSubmitText(current);
        }
      }}
      className={className}
    />
  );
}
