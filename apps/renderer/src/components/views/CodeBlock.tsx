// ============================================================================
// CodeBlock —— 代码块（语言标签 + 复制按钮）
//
//   Markdown 与 ViewSpec{kind:'code'} 共用；复制失败时按钮显示「复制失败」，
//   不静默。语言标签保留 `language-<lang>` class，兼容既有测试与高亮钩子。
// ============================================================================

import { type ReactNode, useEffect, useRef, useState } from 'react';
import { copyText } from '../../lib/resource-client.ts';

export interface CodeBlockProps {
  code: string;
  language?: string;
}

export function CodeBlock({ code, language }: CodeBlockProps): ReactNode {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const handleCopy = async (): Promise<void> => {
    const ok = await copyText(code);
    setState(ok ? 'copied' : 'failed');
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 1600);
  };

  const lang = language !== undefined && language.length > 0 ? language : 'text';
  return (
    <div className="zh-code-block" data-lang={lang}>
      <div className="zh-code-head">
        <span className="zh-code-lang">{lang}</span>
        <button
          type="button"
          className="zh-code-copy"
          data-state={state}
          onClick={() => void handleCopy()}
          aria-label={state === 'copied' ? '已复制' : '复制代码'}
          title="复制代码"
        >
          {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制'}
        </button>
      </div>
      <pre className={`zh-md-pre language-${lang}`}>
        <code className={`language-${lang}`}>{code}</code>
      </pre>
    </div>
  );
}
