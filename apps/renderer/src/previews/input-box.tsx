import type { ReactNode } from 'react';
import { InputBox } from '../components/chat/InputBox.tsx';

export function InputBoxPreview(): ReactNode {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 720 }}>
      <InputBox
        placeholder="单行输入…"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
      />
      <InputBox
        placeholder="多行输入（multiLine）"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={false}
        multiLine
      />
      <InputBox
        placeholder="busy=true"
        onSend={() => undefined}
        onInterrupt={() => undefined}
        busy={true}
      />
    </div>
  );
}
