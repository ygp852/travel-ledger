import { useCallback, useEffect, useRef, type RefObject } from 'react';

export interface VoiceTextareaProps {
  /** External programmatic value (e.g. '' on clear or preset text). Never clobbers active IME composition. */
  value: string;
  onValueChange: (next: string) => void;
  onSubmitText: (text: string) => void;
  autoSubmitEnabled?: boolean;
  autoSubmitDelayMs?: number;
  minAutoSubmitLength?: number;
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
 * Uncontrolled-while-composing auto-growing textarea engineered for Chinese IME & Android streaming voice keyboards.
 * Because React never writes `value` back during active composition, native Android/iOS voice keyboards
 * stream interim words live into the box without losing text or resetting the cursor.
 */
export function VoiceTextarea({
  value,
  onValueChange,
  onSubmitText,
  autoSubmitEnabled = false,
  autoSubmitDelayMs = 1800,
  minAutoSubmitLength = 4,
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
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, maxHeightPx)}px`;
  }, [elRef, maxHeightPx]);

  const scheduleAutoSubmit = useCallback(
    (rawText: string) => {
      clearTimer();
      if (!autoSubmitEnabled || disabled || isComposingRef.current) return;
      const trimmed = rawText.trim();
      if (trimmed.length < minAutoSubmitLength) return;
      if (trimmed === lastAutoSubmittedRef.current) return;

      onAutoCountdownChange?.(true);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        onAutoCountdownChange?.(false);
        const latest = (elRef.current?.value ?? '').trim();
        if (
          !isComposingRef.current &&
          latest.length >= minAutoSubmitLength &&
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

  // Cancel countdown if disabled/unmounted/external cancel signal triggered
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
      enterKeyHint="send"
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
      onInput={(e) => {
        const next = e.currentTarget.value;
        resize();
        if (isComposingRef.current) {
          // Do not interrupt Android/iOS voice keyboard streaming composition!
          clearTimer();
          return;
        }
        lastExternalValueRef.current = next;
        onValueChange(next);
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
